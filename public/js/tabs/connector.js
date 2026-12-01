import { api, requestJson } from '../api.js';
import { escapeAttr, escapeHtml, sanitizeExternalHttpUrl } from '../utils.js';

/**
 * 「连接器测试台」工作区模块
 * 子视图划分：
 * - oauth：来源客户端参数、OAuth 2.1 + S256 PKCE 授权、JWT 解码与令牌生命周期调试
 * - mcp-debug：原始 MCP 工具调试与外部补授权重试
 * - web-chat：复用 OpenAI 兼容模型与连接器用户身份令牌的网页对话测试
 */
export function createConnectorTab(container, ctx) {
  let activeSubTab = 'oauth'; // 'oauth' | 'mcp-debug' | 'web-chat'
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

  // 来源客户端配置表单未保存草稿，避免重绘（如发起授权、显示密钥、状态刷新）清空已输入内容
  let configDraft = null;
  let configDraftProfileId = null;

  // 原始 MCP 工具调试状态
  let mcpTools = [];
  let selectedToolName = null;
  let toolFilter = '';
  let lastListResult = null;
  let lastCallResult = null;
  let lastCallRequest = null; // { name, arguments } 用于「授权完成后重试本次调用」原参数重放
  let argsValidationError = null;
  const toolArgsDraftByName = new Map();

  // 网页对话状态（独立于 IM 会话内存历史）
  let chatHistory = null;
  let chatInputDraft = '';
  let chatPendingUserText = null;
  let chatLastError = null;
  let shouldScrollChatToBottom = false;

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
      if (isEditingConnectorInput()) {
        updateCountdownInPlace();
        return;
      }
      renderView();
    } catch (err) {
      if (!silent) {
        ctx.toast(`获取连接器状态失败：${err.message}`, true);
      }
    }
  }

  async function fetchChatHistory(silent = false) {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      chatHistory = null;
      return;
    }
    try {
      const data = await api.connectorGetChatHistory(profile.id);
      chatHistory = data;
      if (!isEditingConnectorInput()) {
        renderView();
      }
    } catch (err) {
      if (!silent) {
        ctx.toast(`获取连接器网页对话历史失败：${err.message}`, true);
      }
    }
  }

  function isEditingConnectorInput() {
    const activeEl = document.activeElement;
    if (!activeEl || !container.contains(activeEl)) return false;
    if (activeSubTab === 'oauth') {
      return Boolean(activeEl.closest('#connector-config-form'));
    }
    if (activeSubTab === 'mcp-debug') {
      return activeEl.id === 'connector-mcp-args' || activeEl.id === 'connector-mcp-filter';
    }
    if (activeSubTab === 'web-chat') {
      return activeEl.id === 'connector-chat-input';
    }
    return false;
  }

  function getSavedConfigValues(profile) {
    return {
      oauthIssuer: profile.endpoints.oauthIssuer || '',
      resource: profile.sourceClient.resource || profile.endpoints.mcpEndpoint || '',
      clientId: profile.sourceClient.clientId || '',
      clientSecret: profile.sourceClient.clientSecret || '',
      scope: profile.sourceClient.scope || 'mcp',
      tokenAuthMethod: profile.sourceClient.tokenAuthMethod || 'client_secret_basic',
      redirectUri: profile.sourceClient.redirectUri || '',
      authorizationEndpoint: profile.endpoints.authorizationEndpoint || '',
      tokenEndpoint: profile.endpoints.tokenEndpoint || '',
      revocationEndpoint: profile.endpoints.revocationEndpoint || '',
      introspectionEndpoint: profile.endpoints.introspectionEndpoint || '',
    };
  }

  function clearConfigDraft() {
    configDraft = null;
    configDraftProfileId = null;
  }

  function isConfigValuesEqual(a, b) {
    return (
      a.oauthIssuer === b.oauthIssuer &&
      a.resource === b.resource &&
      a.clientId === b.clientId &&
      a.clientSecret === b.clientSecret &&
      a.scope === b.scope &&
      a.tokenAuthMethod === b.tokenAuthMethod &&
      a.redirectUri === b.redirectUri &&
      a.authorizationEndpoint === b.authorizationEndpoint &&
      a.tokenEndpoint === b.tokenEndpoint &&
      a.revocationEndpoint === b.revocationEndpoint &&
      a.introspectionEndpoint === b.introspectionEndpoint
    );
  }

  function readConfigFormValues(formEl) {
    const fd = new FormData(formEl);
    return {
      oauthIssuer: String(fd.get('oauthIssuer') || ''),
      resource: String(fd.get('resource') || ''),
      clientId: String(fd.get('clientId') || ''),
      clientSecret: String(fd.get('clientSecret') || ''),
      scope: String(fd.get('scope') || ''),
      tokenAuthMethod: String(fd.get('tokenAuthMethod') || 'client_secret_basic'),
      redirectUri: String(fd.get('redirectUri') || ''),
      authorizationEndpoint: String(fd.get('authorizationEndpoint') || ''),
      tokenEndpoint: String(fd.get('tokenEndpoint') || ''),
      revocationEndpoint: String(fd.get('revocationEndpoint') || ''),
      introspectionEndpoint: String(fd.get('introspectionEndpoint') || ''),
    };
  }

  function syncConfigDraftFromDom(profile) {
    if (!profile) return;
    const configForm = container.querySelector('#connector-config-form');
    if (!configForm) return;
    const values = readConfigFormValues(configForm);
    const saved = getSavedConfigValues(profile);
    if (isConfigValuesEqual(values, saved)) {
      clearConfigDraft();
    } else {
      configDraft = values;
      configDraftProfileId = profile.id;
    }
  }

  function getEffectiveConfigValues(profile) {
    if (configDraft && configDraftProfileId === profile.id) {
      return configDraft;
    }
    return getSavedConfigValues(profile);
  }

  function hasUnsavedConfigDraft(profile) {
    syncConfigDraftFromDom(profile);
    return Boolean(configDraft && configDraftProfileId === profile.id);
  }

  function buildConfigUpdatePayload(values) {
    return {
      endpoints: {
        oauthIssuer: String(values.oauthIssuer || '').trim(),
        authorizationEndpoint: String(values.authorizationEndpoint || '').trim(),
        tokenEndpoint: String(values.tokenEndpoint || '').trim(),
        revocationEndpoint: String(values.revocationEndpoint || '').trim(),
        introspectionEndpoint: String(values.introspectionEndpoint || '').trim(),
      },
      sourceClient: {
        clientId: String(values.clientId || '').trim(),
        clientSecret: String(values.clientSecret || ''),
        scope: String(values.scope || 'mcp').trim() || 'mcp',
        resource: String(values.resource || '').trim(),
        redirectUri: String(values.redirectUri || '').trim(),
        tokenAuthMethod: String(values.tokenAuthMethod || 'client_secret_basic'),
      },
    };
  }

  async function persistConfigValues(profile, values) {
    await api.updateProfile(profile.id, buildConfigUpdatePayload(values));
    clearConfigDraft();
    await ctx.reloadConfig();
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

  function resetMcpDebugState() {
    mcpTools = [];
    selectedToolName = null;
    toolFilter = '';
    lastListResult = null;
    lastCallResult = null;
    lastCallRequest = null;
    argsValidationError = null;
    toolArgsDraftByName.clear();
  }

  function ensureToolDraft(tool) {
    if (!tool) return '{}';
    if (!toolArgsDraftByName.has(tool.name)) {
      toolArgsDraftByName.set(tool.name, JSON.stringify(buildArgsTemplate(tool.inputSchema), null, 2));
    }
    return toolArgsDraftByName.get(tool.name);
  }

  function resetChatUiState() {
    chatHistory = null;
    chatInputDraft = '';
    chatPendingUserText = null;
    chatLastError = null;
    shouldScrollChatToBottom = false;
  }

  function render() {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">尚未加载激活配置方案。</div>';
      return;
    }
    if (loadedProfileId !== profile.id) {
      clearConfigDraft();
      lastStartResult = null;
      lastExchange = null;
      lastExchangeLabel = '';
      autoRefreshTriggeredForToken = null;
      resetMcpDebugState();
      resetChatUiState();
    }
    renderView();
    void fetchStatus(true);
    void fetchChatHistory(true);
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

    const effectiveMcpEndpoint =
      profile.sourceClient.resource?.trim() ||
      profile.endpoints.mcpEndpoint?.trim() ||
      tokenState?.resource?.trim() ||
      '';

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
                当前激活方案「${escapeHtml(profile.name)}」 · 模拟来源客户端通过连接器完成 OAuth 2.1 授权、用户身份令牌管理、原始 MCP 工具调试与网页模型对话
              </p>
            </div>
            <div class="connector-hero-actions">
              <label class="toggle-control" title="开启后在距 exp 不足 60 秒或调用 MCP 前自动携 resource 刷新并轮换 refresh_token；关闭后允许自然过期以测试 MCP 401">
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

        <nav class="connector-subtabs" role="tablist" aria-label="连接器测试台功能区">
          <button
            type="button"
            role="tab"
            class="connector-subtab ${activeSubTab === 'oauth' ? 'is-active' : ''}"
            aria-selected="${activeSubTab === 'oauth' ? 'true' : 'false'}"
            data-connector-subtab="oauth"
          >
            OAuth 与令牌管理
          </button>
          <button
            type="button"
            role="tab"
            class="connector-subtab ${activeSubTab === 'mcp-debug' ? 'is-active' : ''}"
            aria-selected="${activeSubTab === 'mcp-debug' ? 'true' : 'false'}"
            data-connector-subtab="mcp-debug"
          >
            原始 MCP 工具调试
            ${mcpTools.length > 0 ? `<span class="connector-subtab-count">${mcpTools.length}</span>` : ''}
          </button>
          <button
            type="button"
            role="tab"
            class="connector-subtab ${activeSubTab === 'web-chat' ? 'is-active' : ''}"
            aria-selected="${activeSubTab === 'web-chat' ? 'true' : 'false'}"
            data-connector-subtab="web-chat"
          >
            网页对话
            ${chatHistory?.turnCount > 0 ? `<span class="connector-subtab-count">${chatHistory.turnCount}</span>` : ''}
          </button>
        </nav>

        ${
          activeSubTab === 'oauth'
            ? renderOAuthSection({
                configValues: getEffectiveConfigValues(profile),
                status,
                endpoints,
                tokenState,
                decoded,
                remaining,
                busyAction,
                revealSecret,
                revealRefreshToken,
                selectedTokenTypeHint,
                lastStartResult,
                lastExchange,
                lastExchangeLabel,
              })
            : activeSubTab === 'mcp-debug'
              ? renderMcpDebugSection({
                  tokenState,
                  effectiveMcpEndpoint,
                  busyAction,
                  mcpTools,
                  selectedToolName,
                  toolFilter,
                  lastListResult,
                  lastCallResult,
                  lastCallRequest,
                  argsValidationError,
                  ensureToolDraft,
                })
              : renderWebChatSection({
                  profile,
                  tokenState,
                  effectiveMcpEndpoint,
                  busyAction,
                  chatHistory,
                  chatInputDraft,
                  chatPendingUserText,
                  chatLastError,
                })
        }
      </div>
    `;

    bindEvents(profile, tokenState);

    if (activeSubTab === 'web-chat' && shouldScrollChatToBottom) {
      shouldScrollChatToBottom = false;
      const transcriptEl = container.querySelector('#connector-chat-transcript');
      if (transcriptEl) {
        transcriptEl.scrollTop = transcriptEl.scrollHeight;
      }
    }
  }

  async function executeStartOAuth(profile) {
    const shouldSaveDraft = hasUnsavedConfigDraft(profile);
    const pendingDraftValues = shouldSaveDraft ? { ...configDraft } : null;
    busyAction = 'start-oauth';
    renderView();
    try {
      if (pendingDraftValues) {
        await persistConfigValues(profile, pendingDraftValues);
      }
      const res = await requestJson(
        `/api/connector/oauth/start?profileId=${encodeURIComponent(profile.id)}`,
        { method: 'POST' },
      );
      lastStartResult = res;
      const safeAuthUrl = sanitizeExternalHttpUrl(res.authorizationUrl);
      if (!safeAuthUrl) {
        activeSubTab = 'oauth';
        ctx.toast('连接器入口链接协议不合法（仅允许 http/https），已阻止自动打开', true);
      } else {
        const opened = window.open(safeAuthUrl, '_blank');
        if (opened) {
          ctx.toast('已在新窗口打开连接器入口链接，请完成扫码与授权');
        } else {
          activeSubTab = 'oauth';
          ctx.toast('浏览器拦截了弹窗，请点击「打开授权页」按钮继续');
        }
      }
      await fetchStatus(true);
    } catch (err) {
      ctx.toast(`发起连接器授权失败：${err.message}`, true);
    } finally {
      busyAction = null;
      renderView();
    }
  }

  async function executeRefreshToken(profile) {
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
      return true;
    } catch (err) {
      ctx.toast(`刷新令牌失败：${err.message}`, true);
      return false;
    } finally {
      busyAction = null;
      renderView();
    }
  }

  async function executeMcpListTools(profile) {
    busyAction = 'mcp-list-tools';
    renderView();
    try {
      const res = await api.connectorListTools(profile.id);
      lastListResult = res;
      if (res.tokenRefreshed) {
        autoRefreshTriggeredForToken = null;
        await ctx.reloadConfig();
        await fetchStatus(true);
      }
      if (res.ok) {
        mcpTools = Array.isArray(res.tools) ? res.tools : [];
        if (mcpTools.length > 0 && !mcpTools.some((t) => t.name === selectedToolName)) {
          selectedToolName = mcpTools[0].name;
          argsValidationError = null;
        }
        ctx.toast(
          res.tokenRefreshed
            ? `已自动刷新令牌并拉取 ${mcpTools.length} 个 MCP 工具`
            : `已拉取 ${mcpTools.length} 个 MCP 工具`,
        );
      } else if (res.isUnauthorized) {
        ctx.toast('MCP 返回 HTTP 401：连接器用户身份令牌无效或已过期', true);
      } else {
        ctx.toast(`拉取工具列表失败：${res.errorMessage || `HTTP ${res.httpStatus ?? 'N/A'}`}`, true);
      }
    } catch (err) {
      ctx.toast(`拉取工具列表失败：${err.message}`, true);
    } finally {
      busyAction = null;
      renderView();
    }
  }

  async function executeMcpCallTool(profile, toolName, toolArgs, options = {}) {
    busyAction = options.isRetry ? 'mcp-retry-tool' : 'mcp-call-tool';
    lastCallRequest = { name: toolName, arguments: toolArgs };
    renderView();
    try {
      const res = await api.connectorCallTool(
        { name: toolName, arguments: toolArgs },
        profile.id,
      );
      lastCallResult = res;
      if (res.tokenRefreshed) {
        autoRefreshTriggeredForToken = null;
        await ctx.reloadConfig();
        await fetchStatus(true);
      }
      if (res.ok) {
        ctx.toast(
          options.isRetry
            ? `重试调用 ${toolName} 成功（${res.durationMs}ms）`
            : `工具 ${toolName} 调用成功（${res.durationMs}ms）`,
        );
      } else if (res.isUnauthorized) {
        ctx.toast('MCP 返回 HTTP 401：连接器用户身份令牌无效或已过期', true);
      } else if (res.errorCode === 'USER_NOT_AUTHORIZED') {
        ctx.toast('该工具需要用户补授权，请打开下方授权链接完成后重试', true);
      } else {
        ctx.toast(
          `工具 ${toolName} 返回错误${res.errorCode ? `（${res.errorCode}）` : ''}`,
          true,
        );
      }
    } catch (err) {
      ctx.toast(`调用工具失败：${err.message}`, true);
    } finally {
      busyAction = null;
      renderView();
    }
  }

  async function executeSendChatMessage(profile, rawText) {
    const text = String(rawText ?? '').trim();
    if (!text) {
      ctx.toast('请输入要发送的对话内容', true);
      return;
    }
    busyAction = 'chat-send';
    chatPendingUserText = text;
    chatLastError = null;
    chatInputDraft = '';
    shouldScrollChatToBottom = true;
    renderView();
    try {
      const res = await api.connectorSendChatMessage(text, profile.id);
      if (res.history) {
        chatHistory = res.history;
      }
      if (res.tokenRefreshed) {
        autoRefreshTriggeredForToken = null;
        await ctx.reloadConfig();
        await fetchStatus(true);
      }
      if (res.isUnauthorized) {
        ctx.toast('连接器用户身份令牌无效或已过期（HTTP 401），请刷新令牌或重新授权', true);
      } else if (Array.isArray(res.authLinks) && res.authLinks.length > 0) {
        ctx.toast('本轮工具调用需要用户补授权，请点击对话内的授权链接完成确认', true);
      } else if (res.status === 'max_rounds_exceeded') {
        ctx.toast('已达到单次提问最大 20 轮工具调用上限', true);
      } else if (!res.ok) {
        ctx.toast(`本轮对话未完成：${res.errorCode || '请查看消息提示'}`, true);
      }
      shouldScrollChatToBottom = true;
    } catch (err) {
      const errCode = err?.payload?.error?.code || 'CHAT_REQUEST_FAILED';
      chatLastError = {
        code: errCode,
        message: err instanceof Error ? err.message : String(err),
      };
      // 发送失败时恢复草稿，避免用户输入丢失
      chatInputDraft = text;
      ctx.toast(`发送对话失败：${chatLastError.message}`, true);
    } finally {
      chatPendingUserText = null;
      busyAction = null;
      renderView();
    }
  }

  async function executeClearChat(profile) {
    busyAction = 'chat-clear';
    renderView();
    try {
      const res = await api.connectorClearChatHistory(profile.id);
      chatHistory = res.history;
      chatLastError = null;
      ctx.toast('已清空连接器网页对话历史（不影响测试智能体 IM 会话）');
    } catch (err) {
      ctx.toast(`清空对话失败：${err.message}`, true);
    } finally {
      busyAction = null;
      renderView();
    }
  }

  function bindEvents(profile, tokenState) {
    container.querySelectorAll('[data-connector-subtab]').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        const nextTab = tabBtn.dataset.connectorSubtab;
        if (nextTab && nextTab !== activeSubTab) {
          syncConfigDraftFromDom(profile);
          activeSubTab = nextTab;
          if (nextTab === 'web-chat') {
            shouldScrollChatToBottom = true;
            void fetchChatHistory(true);
          }
          renderView();
        }
      });
    });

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
    const handleConfigFormInput = () => {
      syncConfigDraftFromDom(profile);
    };
    configForm?.addEventListener('input', handleConfigFormInput);
    configForm?.addEventListener('change', handleConfigFormInput);
    configForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const values = readConfigFormValues(configForm);
      configDraft = values;
      configDraftProfileId = profile.id;
      busyAction = 'save-config';
      renderView();
      try {
        await persistConfigValues(profile, values);
        await fetchStatus(true);
        ctx.toast('已保存来源客户端配置');
      } catch (err) {
        ctx.toast(`保存配置失败：${err.message}`, true);
      } finally {
        busyAction = null;
        renderView();
      }
    });

    // 原始 MCP 调试面板输入与工具选择事件
    const toolFilterInput = container.querySelector('#connector-mcp-filter');
    toolFilterInput?.addEventListener('input', () => {
      toolFilter = toolFilterInput.value;
      const listEl = container.querySelector('#connector-mcp-tool-list');
      if (listEl) {
        listEl.innerHTML = renderToolListItems(mcpTools, selectedToolName, toolFilter);
        bindToolItemClicks();
      }
    });

    function bindToolItemClicks() {
      container.querySelectorAll('[data-mcp-select-tool]').forEach((itemBtn) => {
        itemBtn.addEventListener('click', () => {
          const nextName = itemBtn.dataset.mcpSelectTool;
          if (!nextName) return;
          selectedToolName = nextName;
          argsValidationError = null;
          renderView();
        });
      });
    }
    bindToolItemClicks();

    const argsTextarea = container.querySelector('#connector-mcp-args');
    argsTextarea?.addEventListener('input', () => {
      if (!selectedToolName) return;
      const rawValue = argsTextarea.value;
      toolArgsDraftByName.set(selectedToolName, rawValue);
      const parsed = parseArgsJsonObject(rawValue);
      argsValidationError = parsed.ok ? null : parsed.error;
      argsTextarea.classList.toggle('is-invalid', !parsed.ok);
      const errEl = container.querySelector('#connector-mcp-args-error');
      if (errEl) {
        errEl.textContent = argsValidationError || '';
      }
    });

    argsTextarea?.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !busyAction && selectedToolName) {
        event.preventDefault();
        const parsed = parseArgsJsonObject(argsTextarea.value);
        if (!parsed.ok) {
          argsValidationError = parsed.error;
          renderView();
          return;
        }
        void executeMcpCallTool(profile, selectedToolName, parsed.value);
      }
    });

    // 网页对话输入框与快捷发送
    const chatInput = container.querySelector('#connector-chat-input');
    chatInput?.addEventListener('input', () => {
      chatInputDraft = chatInput.value;
    });
    chatInput?.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !busyAction) {
        event.preventDefault();
        void executeSendChatMessage(profile, chatInput.value);
      }
    });

    container.querySelectorAll('[data-chat-prompt]').forEach((promptBtn) => {
      promptBtn.addEventListener('click', () => {
        const promptText = promptBtn.dataset.chatPrompt || '';
        if (!promptText || busyAction) return;
        void executeSendChatMessage(profile, promptText);
      });
    });

    container.querySelectorAll('[data-chat-copy-url]').forEach((copyBtn) => {
      copyBtn.addEventListener('click', async () => {
        const url = copyBtn.dataset.chatCopyUrl || '';
        if (!url) return;
        await copyText(url);
        ctx.toast('已复制授权链接');
      });
    });

    container.querySelectorAll('[data-chat-retry-prompt]').forEach((retryBtn) => {
      retryBtn.addEventListener('click', () => {
        const originalPrompt = retryBtn.dataset.chatRetryPrompt || '';
        if (busyAction) return;
        const followUp = originalPrompt
          ? `我已在轻推网页完成授权，请重新帮我处理：${originalPrompt}`
          : '我已在轻推网页完成授权，请重新重试刚才的操作。';
        void executeSendChatMessage(profile, followUp);
      });
    });

    container.querySelectorAll('[data-connector-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.connectorAction;

        if (action === 'switch-to-oauth') {
          activeSubTab = 'oauth';
          renderView();
          return;
        }

        if (action === 'toggle-secret') {
          syncConfigDraftFromDom(profile);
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
          const shouldSaveDraft = hasUnsavedConfigDraft(profile);
          const pendingDraftValues = shouldSaveDraft ? { ...configDraft } : null;
          busyAction = 'discover';
          renderView();
          try {
            if (pendingDraftValues) {
              await persistConfigValues(profile, pendingDraftValues);
            }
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
          await executeStartOAuth(profile);
          return;
        }

        if (action === 'refresh-token') {
          await executeRefreshToken(profile);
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
            resetMcpDebugState();
            await ctx.reloadConfig();
            ctx.toast('已清空本地授权态，可随时重新发起连接器授权');
          } catch (err) {
            ctx.toast(`清空授权态失败：${err.message}`, true);
          } finally {
            busyAction = null;
            renderView();
          }
          return;
        }

        // 原始 MCP 工具调试操作
        if (action === 'mcp-list-tools') {
          await executeMcpListTools(profile);
          return;
        }

        if (action === 'mcp-reset-args' && selectedToolName) {
          const currentTool = mcpTools.find((t) => t.name === selectedToolName);
          if (currentTool) {
            toolArgsDraftByName.set(
              selectedToolName,
              JSON.stringify(buildArgsTemplate(currentTool.inputSchema), null, 2),
            );
            argsValidationError = null;
            renderView();
          }
          return;
        }

        if (action === 'mcp-format-args' && selectedToolName) {
          const currentDraft = toolArgsDraftByName.get(selectedToolName) ?? '{}';
          const parsed = parseArgsJsonObject(currentDraft);
          if (!parsed.ok) {
            argsValidationError = parsed.error;
            renderView();
            return;
          }
          toolArgsDraftByName.set(selectedToolName, JSON.stringify(parsed.value, null, 2));
          argsValidationError = null;
          renderView();
          return;
        }

        if (action === 'mcp-call-tool' && selectedToolName) {
          const currentDraft = toolArgsDraftByName.get(selectedToolName) ?? '{}';
          const parsed = parseArgsJsonObject(currentDraft);
          if (!parsed.ok) {
            argsValidationError = parsed.error;
            renderView();
            ctx.toast(`入参 JSON 格式无效：${parsed.error}`, true);
            return;
          }
          argsValidationError = null;
          await executeMcpCallTool(profile, selectedToolName, parsed.value);
          return;
        }

        if (action === 'mcp-retry-after-auth' && lastCallRequest) {
          await executeMcpCallTool(profile, lastCallRequest.name, lastCallRequest.arguments, {
            isRetry: true,
          });
          return;
        }

        if (action === 'mcp-refresh-and-retry') {
          if (!tokenState?.refreshToken) {
            ctx.toast('当前缺少可用的 refresh_token，请重新发起连接器授权', true);
            return;
          }
          const refreshed = await executeRefreshToken(profile);
          if (refreshed && lastCallRequest) {
            await executeMcpCallTool(profile, lastCallRequest.name, lastCallRequest.arguments, {
              isRetry: true,
            });
          }
          return;
        }

        if (action === 'mcp-copy-auth-url' && lastCallResult?.authRequired?.authUrl) {
          await copyText(lastCallResult.authRequired.authUrl);
          ctx.toast('已复制授权链接');
          return;
        }

        if (action === 'mcp-copy-result-raw' && lastCallResult) {
          await copyText(JSON.stringify(lastCallResult.raw ?? lastCallResult, null, 2));
          ctx.toast('已复制原始返回 JSON');
          return;
        }

        if (action === 'chat-send') {
          const inputEl = container.querySelector('#connector-chat-input');
          const text = inputEl ? inputEl.value : chatInputDraft;
          await executeSendChatMessage(profile, text);
          return;
        }

        if (action === 'chat-clear') {
          await executeClearChat(profile);
          return;
        }

        if (action === 'chat-dismiss-error') {
          chatLastError = null;
          renderView();
        }
      });
    });
  }

  return { render };
}

function renderOAuthSection({
  configValues,
  status,
  endpoints,
  tokenState,
  decoded,
  remaining,
  busyAction,
  revealSecret,
  revealRefreshToken,
  selectedTokenTypeHint,
  lastStartResult,
  lastExchange,
  lastExchangeLabel,
}) {
  const hasManualOverride = Boolean(
    configValues.authorizationEndpoint ||
      configValues.tokenEndpoint ||
      configValues.revocationEndpoint ||
      configValues.introspectionEndpoint,
  );

  return `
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
                value="${escapeAttr(configValues.oauthIssuer)}"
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
                value="${escapeAttr(configValues.resource)}"
                placeholder="https://qaqtai.qingtui.com/v2/mcp"
              />
            </div>
            <div class="field">
              <label for="cn-clientId">来源客户端 client_id</label>
              <input
                id="cn-clientId"
                name="clientId"
                class="is-mono"
                type="text"
                value="${escapeAttr(configValues.clientId)}"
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
                  value="${escapeAttr(configValues.clientSecret)}"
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
                value="${escapeAttr(configValues.scope)}"
                placeholder="mcp"
              />
            </div>
            <div class="field">
              <label for="cn-tokenAuthMethod">客户端认证方式</label>
              <select id="cn-tokenAuthMethod" name="tokenAuthMethod">
                <option value="client_secret_basic" ${configValues.tokenAuthMethod === 'client_secret_basic' ? 'selected' : ''}>client_secret_basic（Basic Header）</option>
                <option value="client_secret_post" ${configValues.tokenAuthMethod === 'client_secret_post' ? 'selected' : ''}>client_secret_post（Form Body）</option>
              </select>
            </div>
            <div class="field field-full">
              <label for="cn-redirectUri">本地回调 redirect_uri</label>
              <input
                id="cn-redirectUri"
                name="redirectUri"
                class="is-mono"
                type="url"
                value="${escapeAttr(configValues.redirectUri)}"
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
                <input id="cn-authorizationEndpoint" name="authorizationEndpoint" class="is-mono" type="url" value="${escapeAttr(configValues.authorizationEndpoint)}" placeholder="留空采用自动发现" />
              </div>
              <div class="field">
                <label for="cn-tokenEndpoint">token_endpoint</label>
                <input id="cn-tokenEndpoint" name="tokenEndpoint" class="is-mono" type="url" value="${escapeAttr(configValues.tokenEndpoint)}" placeholder="留空采用自动发现" />
              </div>
              <div class="field">
                <label for="cn-revocationEndpoint">revocation_endpoint</label>
                <input id="cn-revocationEndpoint" name="revocationEndpoint" class="is-mono" type="url" value="${escapeAttr(configValues.revocationEndpoint)}" placeholder="留空采用自动发现" />
              </div>
              <div class="field">
                <label for="cn-introspectionEndpoint">introspection_endpoint</label>
                <input id="cn-introspectionEndpoint" name="introspectionEndpoint" class="is-mono" type="url" value="${escapeAttr(configValues.introspectionEndpoint)}" placeholder="留空采用自动发现" />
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
                    ${(() => {
                      const safeStartUrl = sanitizeExternalHttpUrl(lastStartResult.authorizationUrl);
                      return safeStartUrl
                        ? `<a class="btn btn-sm btn-primary" href="${escapeAttr(safeStartUrl)}" target="_blank" rel="opener">打开授权页</a>`
                        : '<span class="badge badge-warn">链接协议不安全，已拦截跳转</span>';
                    })()}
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
  `;
}

function renderMcpDebugSection({
  tokenState,
  effectiveMcpEndpoint,
  busyAction,
  mcpTools,
  selectedToolName,
  toolFilter,
  lastListResult,
  lastCallResult,
  lastCallRequest,
  argsValidationError,
  ensureToolDraft,
}) {
  const selectedTool = mcpTools.find((t) => t.name === selectedToolName) || null;
  const draftText = selectedTool ? ensureToolDraft(selectedTool) : '{}';

  return `
    <section class="connector-panel">
      <div class="mcp-debug-toolbar">
        <div class="mcp-debug-endpoint-meta">
          <span class="badge badge-discovered">来源：连接器用户身份令牌</span>
          <span>MCP 端点</span>
          <span class="mcp-debug-endpoint-url">${escapeHtml(effectiveMcpEndpoint || '未配置目标 MCP resource')}</span>
          ${
            lastListResult?.ok
              ? `<span class="field-hint">已加载 ${mcpTools.length} 个工具（HTTP ${escapeHtml(String(lastListResult.httpStatus ?? 200))} · ${escapeHtml(String(lastListResult.durationMs))}ms${lastListResult.tokenRefreshed ? ' · 已自动刷新令牌' : ''}）</span>`
              : ''
          }
        </div>
        <div class="editor-actions">
          <button
            type="button"
            class="btn btn-primary"
            data-connector-action="mcp-list-tools"
            ${busyAction || !tokenState ? 'disabled' : ''}
          >
            ${busyAction === 'mcp-list-tools' ? '拉取中...' : '拉取工具列表'}
          </button>
        </div>
      </div>

      ${
        !tokenState
          ? `
            <div class="connector-panel-body">
              <div class="connector-empty">
                当前方案尚未获取连接器用户身份令牌，无法调用轻推 MCP Server。请先在「OAuth 与令牌管理」完成连接器授权，或直接点击右上角「发起连接器授权」。
                <div style="margin-top: 10px;">
                  <button type="button" class="btn btn-sm" data-connector-action="switch-to-oauth">前往 OAuth 与令牌管理</button>
                </div>
              </div>
            </div>
          `
          : `
            ${
              lastListResult && !lastListResult.ok
                ? renderListToolsErrorBanner(lastListResult, tokenState, busyAction)
                : ''
            }
            <div class="mcp-debug-grid">
              <aside class="mcp-tool-rail">
                <div class="mcp-tool-rail-head">
                  <div class="mcp-tool-rail-title">
                    <span>MCP 工具列表</span>
                    <span>${mcpTools.length} 个</span>
                  </div>
                  <input
                    id="connector-mcp-filter"
                    class="mcp-tool-search"
                    type="search"
                    value="${escapeAttr(toolFilter)}"
                    placeholder="按工具名或描述筛选..."
                    aria-label="筛选 MCP 工具"
                    ${mcpTools.length === 0 ? 'disabled' : ''}
                  />
                </div>
                <ul id="connector-mcp-tool-list" class="mcp-tool-list">
                  ${renderToolListItems(mcpTools, selectedToolName, toolFilter)}
                </ul>
              </aside>

              <div class="mcp-tool-stage">
                ${
                  selectedTool
                    ? renderSelectedToolStage({
                        tool: selectedTool,
                        draftText,
                        argsValidationError,
                        busyAction,
                      })
                    : `
                      <div class="connector-empty">
                        ${
                          mcpTools.length === 0
                            ? '点击上方「拉取工具列表」，使用当前连接器用户身份令牌获取轻推 MCP Server 可用工具。'
                            : '在左侧选择一个 MCP 工具以查看参数 JSON Schema 并填写调用入参。'
                        }
                      </div>
                    `
                }

                ${
                  lastCallResult
                    ? renderCallResultPanel({
                        result: lastCallResult,
                        lastCallRequest,
                        tokenState,
                        busyAction,
                      })
                    : ''
                }
              </div>
            </div>
          `
      }
    </section>
  `;
}

function renderListToolsErrorBanner(listResult, tokenState, busyAction) {
  if (listResult.isUnauthorized) {
    return `
      <div class="mcp-banner is-danger" role="alert">
        <div class="mcp-banner-title">
          <span>tools/list 返回 HTTP 401：连接器用户身份令牌无效或已过期</span>
          <span class="badge badge-danger">HTTP 401</span>
        </div>
        <div>${escapeHtml(listResult.hint || '请刷新令牌或重新发起连接器授权后重试。')}</div>
        ${
          listResult.wwwAuthenticate
            ? `<div class="field-hint" style="color: inherit;">WWW-Authenticate: <code>${escapeHtml(listResult.wwwAuthenticate)}</code></div>`
            : ''
        }
        <div class="mcp-banner-actions">
          <button
            type="button"
            class="btn btn-sm"
            data-connector-action="refresh-token"
            ${busyAction || !tokenState?.refreshToken ? 'disabled' : ''}
          >
            刷新令牌（Refresh）
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            data-connector-action="start-oauth"
            ${busyAction ? 'disabled' : ''}
          >
            重新发起连接器授权
          </button>
        </div>
      </div>
    `;
  }
  return `
    <div class="mcp-banner is-danger" role="alert">
      <div class="mcp-banner-title">
        <span>tools/list 调用失败（HTTP ${escapeHtml(String(listResult.httpStatus ?? 'N/A'))}）</span>
      </div>
      <div>${escapeHtml(listResult.errorMessage || '未能获取 MCP 工具列表')}</div>
    </div>
  `;
}

function renderToolListItems(tools, selectedToolName, filterText) {
  if (!tools.length) {
    return '<li class="obs-empty">尚未拉取工具列表</li>';
  }
  const needle = (filterText || '').trim().toLowerCase();
  const filtered = needle
    ? tools.filter((t) =>
        `${t.name} ${t.description || ''}`.toLowerCase().includes(needle),
      )
    : tools;

  if (!filtered.length) {
    return '<li class="obs-empty">无匹配工具</li>';
  }

  return filtered
    .map((tool) => {
      const propCount = Object.keys(tool.inputSchema?.properties || {}).length;
      const isSelected = tool.name === selectedToolName;
      return `
        <li>
          <button
            type="button"
            class="mcp-tool-item ${isSelected ? 'is-selected' : ''}"
            data-mcp-select-tool="${escapeAttr(tool.name)}"
          >
            <div class="mcp-tool-item-top">
              <span class="mcp-tool-name" title="${escapeAttr(tool.name)}">${escapeHtml(tool.name)}</span>
              <span class="badge">${propCount} 参数</span>
            </div>
            <span class="mcp-tool-desc">${escapeHtml(tool.description || '无描述')}</span>
          </button>
        </li>
      `;
    })
    .join('');
}

function renderSelectedToolStage({ tool, draftText, argsValidationError, busyAction }) {
  const properties = tool.inputSchema?.properties && typeof tool.inputSchema.properties === 'object'
    ? tool.inputSchema.properties
    : {};
  const requiredSet = new Set(
    Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [],
  );
  const propEntries = Object.entries(properties);

  return `
    <div class="mcp-tool-header">
      <div>
        <h4>${escapeHtml(tool.name)}</h4>
        <p>${escapeHtml(tool.description || '该工具未提供描述说明')}</p>
      </div>
    </div>

    ${
      propEntries.length > 0
        ? `
          <table class="mcp-schema-table" aria-label="工具参数定义">
            <thead>
              <tr>
                <th>参数名</th>
                <th>类型</th>
                <th>必填</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              ${propEntries
                .map(([key, def]) => {
                  const typeLabel = formatSchemaType(def);
                  const isReq = requiredSet.has(key);
                  const desc = typeof def?.description === 'string' ? def.description : '-';
                  return `
                    <tr>
                      <td class="is-mono" style="font-family: var(--font-mono); font-weight: 500;">${escapeHtml(key)}</td>
                      <td style="font-family: var(--font-mono); color: var(--ink-secondary);">${escapeHtml(typeLabel)}</td>
                      <td>${isReq ? '<span class="badge badge-warn">必填</span>' : '<span class="badge">可选</span>'}</td>
                      <td>${escapeHtml(desc)}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        `
        : '<div class="field-hint">该工具无声明入参字段，可直接传入 <code>{}</code> 执行调用。</div>'
    }

    <details class="optional-overrides">
      <summary>查看原始参数 JSON Schema</summary>
      <pre class="obs-json">${escapeHtml(JSON.stringify(tool.inputSchema || { type: 'object', properties: {} }, null, 2))}</pre>
    </details>

    <div class="mcp-args-block">
      <div class="mcp-args-head">
        <label for="connector-mcp-args">调用入参（JSON 对象）</label>
        <div class="editor-actions">
          <button type="button" class="btn btn-sm" data-connector-action="mcp-reset-args" ${busyAction ? 'disabled' : ''}>
            生成示例入参
          </button>
          <button type="button" class="btn btn-sm" data-connector-action="mcp-format-args" ${busyAction ? 'disabled' : ''}>
            格式化 JSON
          </button>
        </div>
      </div>

      <textarea
        id="connector-mcp-args"
        class="mcp-args-textarea ${argsValidationError ? 'is-invalid' : ''}"
        spellcheck="false"
        placeholder="{}"
      >${escapeHtml(draftText)}</textarea>

      <div id="connector-mcp-args-error" class="mcp-args-error">${escapeHtml(argsValidationError || '')}</div>

      <div class="mcp-args-actions">
        <span class="field-hint">快捷键：Cmd / Ctrl + Enter 立即执行 · 调用结果同步推送至全链路实时观测面板</span>
        <button
          type="button"
          class="btn btn-primary"
          data-connector-action="mcp-call-tool"
          ${busyAction ? 'disabled' : ''}
        >
          ${busyAction === 'mcp-call-tool' ? '执行中...' : '执行工具调用'}
        </button>
      </div>
    </div>
  `;
}

function renderCallResultPanel({ result, lastCallRequest, tokenState, busyAction }) {
  const statusPillClass = result.ok ? 'is-live' : result.isUnauthorized ? 'is-error' : 'is-warn';
  const statusPillText = result.ok
    ? '调用成功'
    : result.isUnauthorized
      ? 'HTTP 401 未授权'
      : 'MCP 返回 isError';

  const formattedContent = tryPrettyJson(result.contentText);

  return `
    <div class="mcp-result-panel" id="connector-mcp-result">
      <div class="mcp-result-bar">
        <div class="mcp-result-badges">
          <span class="status-pill ${statusPillClass}">${escapeHtml(statusPillText)}</span>
          <span class="badge">工具: ${escapeHtml(result.toolName)}</span>
          <span class="badge ${result.httpStatus === 401 ? 'badge-danger' : result.httpStatus === 200 ? 'badge-discovered' : ''}">HTTP ${escapeHtml(String(result.httpStatus ?? 'N/A'))}</span>
          <span class="badge ${result.isError ? 'badge-warn' : ''}">isError: ${result.isError ? 'true' : 'false'}</span>
          ${
            result.errorCode
              ? `<span class="badge badge-danger">error_code: ${escapeHtml(result.errorCode)}</span>`
              : ''
          }
          <span class="badge">${escapeHtml(String(result.durationMs))}ms</span>
          ${result.tokenRefreshed ? '<span class="badge badge-discovered">已自动刷新令牌</span>' : ''}
        </div>
        <span class="badge badge-discovered">来源：${escapeHtml(result.tokenSourceLabel || '连接器用户身份令牌')}</span>
      </div>

      ${
        result.isUnauthorized
          ? `
            <div class="mcp-banner is-danger" role="alert">
              <div class="mcp-banner-title">HTTP 401：连接器用户身份令牌无效或已过期</div>
              <div>${escapeHtml(result.hint || '请点击「刷新令牌（Refresh）」续期，或重新发起连接器授权。')}</div>
              ${
                result.wwwAuthenticate
                  ? `<div class="field-hint" style="color: inherit;">WWW-Authenticate: <code>${escapeHtml(result.wwwAuthenticate)}</code></div>`
                  : ''
              }
              <div class="mcp-banner-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  data-connector-action="mcp-refresh-and-retry"
                  ${busyAction || !tokenState?.refreshToken ? 'disabled' : ''}
                >
                  ${busyAction === 'refresh-token' || busyAction === 'mcp-retry-tool' ? '处理中...' : '刷新令牌并重试本次调用'}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  data-connector-action="refresh-token"
                  ${busyAction || !tokenState?.refreshToken ? 'disabled' : ''}
                >
                  仅刷新令牌（Refresh）
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  data-connector-action="start-oauth"
                  ${busyAction ? 'disabled' : ''}
                >
                  重新发起连接器授权
                </button>
              </div>
            </div>
          `
          : ''
      }

      ${
        result.authRequired
          ? `
            <div class="mcp-auth-callout" role="region" aria-label="外部补授权引导">
              <div class="mcp-auth-callout-head">
                <span class="mcp-auth-callout-title">需要用户完成外部补授权（USER_NOT_AUTHORIZED）</span>
                ${
                  result.authRequired.firstAuth === true
                    ? '<span class="badge badge-warn">首次授权</span>'
                    : result.authRequired.firstAuth === false
                      ? '<span class="badge badge-warn">增量补授权</span>'
                      : ''
                }
              </div>
              <p class="mcp-auth-message">${escapeHtml(result.authRequired.authMessage)}</p>
              ${
                Array.isArray(result.authRequired.missingPermissions) &&
                result.authRequired.missingPermissions.length > 0
                  ? `
                    <div class="mcp-auth-perms">
                      <span>缺少权限点：</span>
                      ${result.authRequired.missingPermissions
                        .map((perm) => `<span class="badge badge-warn">${escapeHtml(perm)}</span>`)
                        .join('')}
                    </div>
                  `
                  : ''
              }
              ${
                result.authRequired.authUrl
                  ? `<p class="mcp-auth-link-preview">${escapeHtml(result.authRequired.authUrl)}</p>`
                  : ''
              }
              <div class="mcp-auth-actions">
                ${(() => {
                  const safeAuthUrl = sanitizeExternalHttpUrl(result.authRequired.authUrl);
                  if (safeAuthUrl) {
                    return `
                      <a
                        class="btn btn-primary"
                        href="${escapeAttr(safeAuthUrl)}"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        打开授权链接
                      </a>
                      <button type="button" class="btn btn-sm" data-connector-action="mcp-copy-auth-url">
                        复制授权链接
                      </button>
                    `;
                  }
                  return result.authRequired.authUrl
                    ? '<span class="badge badge-warn">授权链接协议不安全（仅允许 http/https），已拦截跳转</span>'
                    : '';
                })()}
                <button
                  type="button"
                  class="btn"
                  data-connector-action="mcp-retry-after-auth"
                  ${busyAction || !lastCallRequest ? 'disabled' : ''}
                >
                  ${busyAction === 'mcp-retry-tool' ? '正在重试调用...' : '授权完成后重试本次调用'}
                </button>
              </div>
            </div>
          `
          : ''
      }

      ${
        !result.ok && !result.isUnauthorized && !result.authRequired && (result.hint || result.errorDetail?.message)
          ? `
            <div class="mcp-banner is-warn" role="alert">
              <div class="mcp-banner-title">
                <span>MCP 业务拒绝${result.errorCode ? `（${escapeHtml(result.errorCode)}）` : ''}</span>
              </div>
              ${result.hint ? `<div>${escapeHtml(result.hint)}</div>` : ''}
              ${result.errorDetail?.message ? `<div>服务端说明：${escapeHtml(result.errorDetail.message)}</div>` : ''}
            </div>
          `
          : ''
      }

      <div class="mcp-result-body">
        ${
          formattedContent
            ? `
              <div class="mcp-result-section-head">
                <span>返回内容（content）</span>
              </div>
              <pre class="mcp-code-box">${escapeHtml(formattedContent)}</pre>
            `
            : ''
        }

        <div class="mcp-result-section-head">
          <span>原始返回 JSON</span>
          <button type="button" class="btn btn-sm btn-ghost" data-connector-action="mcp-copy-result-raw">
            复制原始 JSON
          </button>
        </div>
        <pre class="mcp-code-box">${escapeHtml(JSON.stringify(result.raw ?? result, null, 2))}</pre>
      </div>
    </div>
  `;
}

function renderWebChatSection({
  profile,
  tokenState,
  effectiveMcpEndpoint,
  busyAction,
  chatHistory,
  chatInputDraft,
  chatPendingUserText,
  chatLastError,
}) {
  const messages = Array.isArray(chatHistory?.messages) ? chatHistory.messages : [];
  const turnCount = chatHistory?.turnCount ?? 0;
  const maxTurns = chatHistory?.maxTurns ?? 20;
  const llmModel = profile.llm?.model?.trim() || '';
  const llmBaseUrl = profile.llm?.baseUrl?.trim() || '';
  const llmConfigured = Boolean(llmModel && llmBaseUrl);
  const canSend = Boolean(tokenState && llmConfigured && !busyAction);

  // 为每条助手消息匹配同轮 user 提问原文，供「授权完成后重试上一问」复用
  const userTextByTurnId = new Map();
  for (const m of messages) {
    if (m.role === 'user') {
      userTextByTurnId.set(m.turnId, m.content);
    }
  }

  return `
    <section class="connector-panel connector-chat-shell">
      <div class="connector-chat-toolbar">
        <div class="connector-chat-meta">
          <span class="badge ${llmConfigured ? 'badge-discovered' : 'badge-warn'}">
            模型：${escapeHtml(llmModel || '未配置')}
          </span>
          <span class="badge badge-discovered">来源：连接器用户身份令牌</span>
          <span class="badge">历史：${escapeHtml(String(turnCount))} / ${escapeHtml(String(maxTurns))} 轮</span>
          <span class="field-hint">独立于测试智能体 IM 会话内存</span>
        </div>
        <div class="editor-actions">
          <button
            type="button"
            class="btn btn-sm btn-danger"
            data-connector-action="chat-clear"
            ${busyAction || messages.length === 0 ? 'disabled' : ''}
          >
            ${busyAction === 'chat-clear' ? '清空中...' : '清空对话'}
          </button>
        </div>
      </div>

      ${
        !tokenState
          ? `
            <div class="mcp-banner is-warn" role="alert">
              <div class="mcp-banner-title">
                <span>尚未完成连接器 OAuth 授权，暂无连接器用户身份令牌</span>
                <span class="badge badge-warn">未授权</span>
              </div>
              <div>网页对话需要使用当前方案的连接器用户身份令牌连接轻推 MCP Server。请先发起连接器授权完成扫码与确认，或前往「OAuth 与令牌管理」检查来源客户端配置。</div>
              <div class="mcp-banner-actions">
                <button type="button" class="btn btn-sm btn-primary" data-connector-action="start-oauth" ${busyAction ? 'disabled' : ''}>
                  发起连接器授权
                </button>
                <button type="button" class="btn btn-sm" data-connector-action="switch-to-oauth">
                  前往 OAuth 与令牌管理
                </button>
              </div>
            </div>
          `
          : ''
      }

      ${
        !llmConfigured
          ? `
            <div class="mcp-banner is-warn" role="alert">
              <div class="mcp-banner-title">
                <span>尚未配置 OpenAI 兼容模型参数</span>
                <span class="badge badge-warn">需配置模型</span>
              </div>
              <div>连接器网页对话与测试智能体共用同一套 OpenAI 兼容模型配置。请前往「全局配置与环境预设」填写 <code>baseUrl</code> 与 <code>model</code>。</div>
            </div>
          `
          : ''
      }

      ${
        chatLastError
          ? `
            <div class="mcp-banner is-danger" role="alert">
              <div class="mcp-banner-title">
                <span>本轮发送未能执行（${escapeHtml(chatLastError.code)}）</span>
              </div>
              <div>${escapeHtml(chatLastError.message)}</div>
              <div class="mcp-banner-actions">
                ${
                  chatLastError.code === 'MISSING_CONNECTOR_TOKEN'
                    ? `
                      <button type="button" class="btn btn-sm btn-primary" data-connector-action="start-oauth" ${busyAction ? 'disabled' : ''}>
                        发起连接器授权
                      </button>
                    `
                    : ''
                }
                <button type="button" class="btn btn-sm" data-connector-action="chat-dismiss-error">
                  收起提示
                </button>
              </div>
            </div>
          `
          : ''
      }

      <div id="connector-chat-transcript" class="connector-chat-transcript" aria-live="polite">
        ${
          messages.length === 0 && !chatPendingUserText
            ? `
              <div class="connector-chat-empty">
                <h4>使用连接器用户身份令牌开始网页对话</h4>
                <p>
                  每轮对话自动拉取轻推 MCP Server（<code>${escapeHtml(effectiveMcpEndpoint || '未配置')}</code>）的工具定义并执行最多 20 轮 OpenAI 工具调用循环；触发缺授权（<code>USER_NOT_AUTHORIZED</code>）时将直接在气泡内呈现可点击授权链接。
                </p>
                ${
                  canSend
                    ? `
                      <div class="connector-chat-prompts">
                        <button type="button" class="btn btn-sm" data-chat-prompt="请先介绍一下你当前可用的轻推 MCP 工具能力。">
                          试一试：列出可用 MCP 工具能力
                        </button>
                        <button type="button" class="btn btn-sm" data-chat-prompt="帮我查询今天的日程安排。">
                          试一试：查询今日日程
                        </button>
                        <button type="button" class="btn btn-sm" data-chat-prompt="帮我查询我的待办审批单。">
                          试一试：查询待办审批（验证补授权）
                        </button>
                      </div>
                    `
                    : ''
                }
              </div>
            `
            : `
              ${messages
                .map((msg) =>
                  renderChatMessageBubble({
                    msg,
                    originalUserText: userTextByTurnId.get(msg.turnId) || '',
                    tokenState,
                    busyAction,
                  }),
                )
                .join('')}
              ${
                chatPendingUserText
                  ? `
                    <article class="chat-msg chat-msg-user">
                      <div class="chat-msg-head">
                        <span>你</span>
                        <span>刚刚</span>
                      </div>
                      <div class="chat-msg-body">${escapeHtml(chatPendingUserText)}</div>
                    </article>
                    <article class="chat-msg chat-msg-assistant is-pending">
                      <div class="chat-msg-head">
                        <span>模型助手 · ${escapeHtml(llmModel || 'OpenAI')}</span>
                        <span class="status-pill is-warn">执行中</span>
                      </div>
                      <div class="chat-msg-body chat-pending-note">正在拉取 MCP 工具并与大模型执行工具调用循环，可同步查看右侧实时观测面板...</div>
                    </article>
                  `
                  : ''
              }
            `
        }
      </div>

      <div class="connector-chat-composer">
        <textarea
          id="connector-chat-input"
          class="connector-chat-input"
          rows="3"
          placeholder="${
            !tokenState
              ? '请先完成连接器 OAuth 授权后再发起网页对话...'
              : !llmConfigured
                ? '请先在全局配置中填写 OpenAI 兼容模型地址与模型名称...'
                : '输入问题，测试外部智能体通过连接器用户身份令牌调用轻推 MCP（Cmd / Ctrl + Enter 发送）...'
          }"
          ${busyAction === 'chat-send' ? 'disabled' : ''}
        >${escapeHtml(chatInputDraft)}</textarea>
        <div class="connector-chat-composer-bar">
          <span class="field-hint">快捷键：Cmd / Ctrl + Enter 发送 · 全部模型请求与 MCP 工具调用同步写入实时观测面板</span>
          <button
            type="button"
            class="btn btn-primary"
            data-connector-action="chat-send"
            ${canSend ? '' : 'disabled'}
          >
            ${busyAction === 'chat-send' ? '对话处理中...' : '发送消息'}
          </button>
        </div>
      </div>
    </section>
  `;
}

function renderChatMessageBubble({ msg, originalUserText, tokenState, busyAction }) {
  if (msg.role === 'user') {
    return `
      <article class="chat-msg chat-msg-user">
        <div class="chat-msg-head">
          <span>你</span>
          <span>${escapeHtml(formatIso(msg.createdAt))}</span>
        </div>
        <div class="chat-msg-body">${escapeHtml(msg.content)}</div>
      </article>
    `;
  }

  const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
  const authLinks = Array.isArray(msg.authLinks) ? msg.authLinks : [];
  const stateClass = msg.isUnauthorized || msg.status === 'error'
    ? 'is-error'
    : authLinks.length > 0 || msg.status === 'max_rounds_exceeded'
      ? 'is-auth-required'
      : 'is-normal';

  return `
    <article class="chat-msg chat-msg-assistant ${stateClass}">
      <div class="chat-msg-head">
        <div class="chat-msg-head-left">
          <span>模型助手</span>
          ${msg.model ? `<span class="badge">${escapeHtml(msg.model)}</span>` : ''}
          ${msg.roundsUsed ? `<span class="badge">${escapeHtml(String(msg.roundsUsed))} 轮</span>` : ''}
          ${toolCalls.length > 0 ? `<span class="badge badge-discovered">${escapeHtml(String(toolCalls.length))} 次 MCP 调用</span>` : ''}
          ${msg.tokenRefreshed ? '<span class="badge badge-discovered">已自动刷新令牌</span>' : ''}
          ${msg.isUnauthorized ? '<span class="badge badge-danger">HTTP 401</span>' : ''}
        </div>
        <span class="chat-msg-time">${escapeHtml(formatIso(msg.createdAt))}</span>
      </div>

      ${toolCalls.length > 0 ? renderChatToolCallsDrawer(toolCalls) : ''}

      ${
        authLinks.length > 0
          ? authLinks
              .map(
                (item) => `
                  <div class="mcp-auth-callout chat-auth-callout" role="region" aria-label="外部补授权链接">
                    <div class="mcp-auth-callout-head">
                      <span class="mcp-auth-callout-title">
                        需要完成外部补授权（USER_NOT_AUTHORIZED） · <code>${escapeHtml(item.toolName)}</code>
                      </span>
                      ${
                        item.firstAuth === true
                          ? '<span class="badge badge-warn">首次授权</span>'
                          : item.firstAuth === false
                            ? '<span class="badge badge-warn">增量补授权</span>'
                            : ''
                      }
                    </div>
                    <p class="mcp-auth-message">${escapeHtml(item.authMessage)}</p>
                    ${
                      Array.isArray(item.missingPermissions) && item.missingPermissions.length > 0
                        ? `
                          <div class="mcp-auth-perms">
                            <span>缺少权限点：</span>
                            ${item.missingPermissions
                              .map((perm) => `<span class="badge badge-warn">${escapeHtml(perm)}</span>`)
                              .join('')}
                          </div>
                        `
                        : ''
                    }
                    ${
                      item.authUrl
                        ? `<p class="mcp-auth-link-preview">${escapeHtml(item.authUrl)}</p>`
                        : ''
                    }
                    <div class="mcp-auth-actions">
                      ${(() => {
                        const safeAuthUrl = sanitizeExternalHttpUrl(item.authUrl);
                        if (safeAuthUrl) {
                          return `
                            <a
                              class="btn btn-sm btn-primary"
                              href="${escapeAttr(safeAuthUrl)}"
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              打开授权链接
                            </a>
                            <button
                              type="button"
                              class="btn btn-sm"
                              data-chat-copy-url="${escapeAttr(safeAuthUrl)}"
                            >
                              复制授权链接
                            </button>
                          `;
                        }
                        return item.authUrl
                          ? '<span class="badge badge-warn">授权链接协议不安全（仅允许 http/https），已拦截跳转</span>'
                          : '';
                      })()}
                      <button
                        type="button"
                        class="btn btn-sm"
                        data-chat-retry-prompt="${escapeAttr(originalUserText)}"
                        ${busyAction ? 'disabled' : ''}
                      >
                        授权完成后继续重试
                      </button>
                    </div>
                  </div>
                `,
              )
              .join('')
          : ''
      }

      ${
        msg.isUnauthorized
          ? `
            <div class="mcp-banner is-danger chat-inline-banner" role="alert">
              <div class="mcp-banner-title">HTTP 401：连接器用户身份令牌无效或已过期</div>
              ${msg.hint ? `<div>${escapeHtml(msg.hint)}</div>` : ''}
              ${
                msg.wwwAuthenticate
                  ? `<div class="field-hint" style="color: inherit;">WWW-Authenticate: <code>${escapeHtml(msg.wwwAuthenticate)}</code></div>`
                  : ''
              }
              <div class="mcp-banner-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  data-connector-action="refresh-token"
                  ${busyAction || !tokenState?.refreshToken ? 'disabled' : ''}
                >
                  刷新令牌（Refresh）
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  data-connector-action="start-oauth"
                  ${busyAction ? 'disabled' : ''}
                >
                  重新发起连接器授权
                </button>
              </div>
            </div>
          `
          : ''
      }

      <div class="chat-msg-body">${escapeHtml(msg.content)}</div>
    </article>
  `;
}

function renderChatToolCallsDrawer(toolCalls) {
  const errCount = toolCalls.filter((t) => t.isError || !t.ok).length;
  const authCount = toolCalls.filter((t) => t.errorCode === 'USER_NOT_AUTHORIZED').length;
  const summarySuffix =
    authCount > 0
      ? ` · ${authCount} 项需外部补授权`
      : errCount > 0
        ? ` · ${errCount} 次返回错误`
        : ' · 全部成功';

  return `
    <details class="chat-tools-drawer">
      <summary>
        <span>展开本轮 MCP 工具调用明细（${escapeHtml(String(toolCalls.length))} 次${escapeHtml(summarySuffix)}）</span>
      </summary>
      <div class="chat-tool-list">
        ${toolCalls
          .map((call) => {
            const statusBadge = call.ok
              ? '<span class="badge badge-active">成功</span>'
              : call.errorCode
                ? `<span class="badge badge-danger">${escapeHtml(call.errorCode)}</span>`
                : '<span class="badge badge-warn">失败</span>';
            const prettyArgs = JSON.stringify(call.arguments ?? {}, null, 2);
            const prettyResult = tryPrettyJson(call.contentText || call.errorMessage || '');
            return `
              <div class="chat-tool-card">
                <div class="chat-tool-card-head">
                  <div class="chat-tool-card-title">
                    <span class="badge">第 ${escapeHtml(String(call.round))} 轮</span>
                    <span class="chat-tool-name">${escapeHtml(call.toolName)}</span>
                    ${statusBadge}
                  </div>
                  <div class="chat-tool-card-meta">
                    <span>HTTP ${escapeHtml(String(call.httpStatus ?? 'N/A'))}</span>
                    <span>${escapeHtml(String(call.durationMs ?? 0))}ms</span>
                  </div>
                </div>
                <div class="chat-tool-io">
                  <div>
                    <div class="chat-tool-io-label">入参（arguments）</div>
                    <pre class="chat-tool-code">${escapeHtml(prettyArgs)}</pre>
                  </div>
                  <div>
                    <div class="chat-tool-io-label">执行结果${call.errorCode ? `（${escapeHtml(call.errorCode)}）` : ''}</div>
                    <pre class="chat-tool-code">${escapeHtml(prettyResult || '（空）')}</pre>
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </details>
  `;
}

function buildArgsTemplate(inputSchema) {
  const properties = inputSchema?.properties;
  if (!properties || typeof properties !== 'object') {
    return {};
  }
  const result = {};
  for (const [key, def] of Object.entries(properties)) {
    if (!def || typeof def !== 'object') {
      result[key] = '';
      continue;
    }
    if (def.default !== undefined) {
      result[key] = def.default;
      continue;
    }
    if (Array.isArray(def.enum) && def.enum.length > 0) {
      result[key] = def.enum[0];
      continue;
    }
    const schemaType = Array.isArray(def.type) ? def.type[0] : def.type;
    switch (schemaType) {
      case 'number':
      case 'integer':
        result[key] = 0;
        break;
      case 'boolean':
        result[key] = false;
        break;
      case 'array':
        result[key] = [];
        break;
      case 'object':
        result[key] = {};
        break;
      default:
        result[key] = '';
    }
  }
  return result;
}

function formatSchemaType(def) {
  if (!def || typeof def !== 'object') return 'any';
  if (Array.isArray(def.enum) && def.enum.length > 0) {
    return `enum(${def.enum.map((v) => JSON.stringify(v)).join(' | ')})`;
  }
  if (Array.isArray(def.type)) {
    return def.type.join(' | ');
  }
  return def.type || 'any';
}

function parseArgsJsonObject(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '入参必须是 JSON 对象（例如 {"keyword": "测试"}）' };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '无效 JSON' };
  }
}

function tryPrettyJson(text) {
  if (!text) return '';
  const trimmed = String(text).trim();
  if (!trimmed) return '';
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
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
