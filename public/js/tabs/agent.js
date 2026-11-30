import { api } from '../api.js';

const SOCKET_STATUS_META = {
  disconnected: { label: '未连接', pillClass: '' },
  connecting: { label: '连接中', pillClass: 'is-warn' },
  connected: { label: '已连接', pillClass: 'is-live' },
  reconnecting: { label: '重连中', pillClass: 'is-warn' },
  error: { label: '连接异常', pillClass: 'is-error' },
};

const IDENTITY_MODE_OPTIONS = [
  {
    value: 'im_user_only',
    title: '仅用户身份令牌',
    badge: '默认',
    desc: '仅提取入站事件的 event.user_token 调用轻推 MCP；缺失时不回退，且不透传群聊 _meta。',
  },
  {
    value: 'im_user_with_app_fallback',
    title: '优先用户身份，缺失回退应用身份',
    badge: '自动回退',
    desc: '优先使用 event.user_token；缺失时自动以助理凭证走 client_credentials 换取应用身份令牌。',
  },
  {
    value: 'app_only',
    title: '强制使用应用身份令牌',
    badge: '应用身份',
    desc: '始终使用缓存的应用身份令牌（提前 60 秒续取）；群聊调用时自动透传 _meta["qingtui/channel_id"]。',
  },
];

/**
 * 「测试智能体」控制台工作区
 * 负责轻推助理长连接启停、MCP 身份模式切换、IM 用户身份令牌与应用身份令牌诊断、
 * 可见范围白名单控制及活跃会话管理。
 */
export function createAgentTab(container, ctx) {
  let status = null;
  let loading = false;
  let busyAction = '';
  let refreshTimer = null;

  async function loadStatus(silent = false) {
    if (loading && silent) return;
    loading = true;
    try {
      status = await api.getAgentStatus();
      render();
    } catch (err) {
      if (!silent) {
        ctx.toast(`加载测试智能体状态失败：${err.message}`, true);
      }
    } finally {
      loading = false;
    }
  }

  function scheduleLiveRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void loadStatus(true);
    }, 180);
  }

  function handleLiveEvent(event) {
    if (!event) return;
    if (
      event.type === 'socket' ||
      event.type === 'inbound' ||
      event.type === 'token' ||
      event.type === 'mcp' ||
      event.type === 'llm' ||
      event.type === 'outbound' ||
      event.type === 'system'
    ) {
      scheduleLiveRefresh();
    }
  }

  function updateTokenCountdownsInPlace() {
    const userExpMs = status?.lastInboundUserToken?.decoded?.expiresAtMs ?? null;
    updateCountdownBadge(
      container.querySelector('#agent-user-token-countdown'),
      userExpMs,
    );

    const appExpMs = status?.appTokenCache?.cached
      ? status.appTokenCache.expiresAtMs ?? null
      : null;
    updateCountdownBadge(
      container.querySelector('#agent-app-token-countdown'),
      appExpMs,
    );

    container.querySelectorAll('[data-pending-auth-expires]').forEach((el) => {
      const expiresAtMs = Number(el.dataset.pendingAuthExpires);
      if (Number.isFinite(expiresAtMs)) {
        updateCountdownBadge(el, expiresAtMs);
      }
    });
  }

  // 每秒局部更新令牌过期倒计时，避免重建页面交互焦点
  setInterval(updateTokenCountdownsInPlace, 1000);

  function render() {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">尚未加载激活配置方案。</div>';
      return;
    }

    const conn = status?.connection ?? {
      status: 'disconnected',
      authenticated: false,
      lastError: null,
      openUrl: profile.endpoints.openApiBaseUrl,
      profileId: profile.id,
      profileName: profile.name,
      appid: profile.assistant.appid,
      socketUrl: profile.endpoints.socketUrl,
      connectedAt: null,
    };

    const settings = status?.settings ?? profile.agentSettings;
    const whitelist = status?.whitelist ?? {
      enabled: Boolean(settings.whitelistEnabled),
      synced: false,
      followerCount: 0,
      channelCount: 0,
      lastSyncedAt: null,
      lastError: null,
      tokenSource: null,
    };
    const sessions = Array.isArray(status?.sessions) ? status.sessions : [];
    const pendingAuthRequests = Array.isArray(status?.pendingAuthRequests)
      ? status.pendingAuthRequests
      : [];
    const lastUserToken = status?.lastInboundUserToken ?? null;
    const appTokenCache = status?.appTokenCache ?? {
      cached: false,
      tokenEndpoint: null,
      resource: profile.endpoints.mcpEndpoint || null,
      issuedAt: null,
      expiresAt: null,
      expiresAtMs: null,
      remainingSeconds: null,
      isExpired: null,
      tokenPreview: null,
      decoded: null,
    };

    const missingFields = [];
    if (!profile.assistant.appid?.trim()) missingFields.push('助理 appid');
    if (!profile.assistant.appsecret?.trim()) missingFields.push('助理 appsecret');
    if (!profile.endpoints.socketUrl?.trim()) missingFields.push('轻推消息代理地址');

    const statusMeta = SOCKET_STATUS_META[conn.status] ?? SOCKET_STATUS_META.disconnected;
    const statusLabel =
      conn.status === 'connected' && conn.authenticated
        ? '已连接（已认证）'
        : statusMeta.label;
    const isActive = conn.status !== 'disconnected';

    const userClaims = lastUserToken?.decoded?.claims ?? null;
    const userRemaining = computeRemaining(lastUserToken?.decoded?.expiresAtMs ?? null);
    const appClaims = appTokenCache.decoded?.claims ?? null;
    const appRemaining = appTokenCache.cached
      ? computeRemaining(appTokenCache.expiresAtMs ?? null)
      : null;

    container.innerHTML = `
      <div class="agent-console">
        <section class="agent-panel" aria-label="助理长连接控制">
          <div class="agent-panel-head">
            <div class="agent-head-main">
              <div class="agent-title-row">
                <h2>测试智能体控制台</h2>
                <span class="status-pill ${statusMeta.pillClass}" id="agent-status-pill">
                  <span class="status-dot" aria-hidden="true"></span>
                  <span>${escapeHtml(statusLabel)}</span>
                </span>
              </div>
              <p class="agent-subtitle">
                以当前激活方案的助理凭证接入轻推消息代理，接收单聊与群聊 @助理 消息，结合轻推 MCP 工具与共享大模型执行多轮对话（上限 8 轮）。
              </p>
            </div>
            <div class="agent-head-actions">
              <button
                type="button"
                class="btn btn-primary"
                id="agent-connect-btn"
                ${busyAction || missingFields.length > 0 ? 'disabled' : ''}
              >
                ${busyAction === 'connect' ? '连接中...' : isActive ? '重新连接' : '连接长连接'}
              </button>
              <button
                type="button"
                class="btn btn-danger"
                id="agent-disconnect-btn"
                ${busyAction || !isActive ? 'disabled' : ''}
              >
                ${busyAction === 'disconnect' ? '断开中...' : '断开连接'}
              </button>
            </div>
          </div>

          ${
            missingFields.length > 0
              ? `
                <div class="agent-banner is-warn">
                  <div>
                    <strong>缺少建连配置：</strong>请先补充 ${escapeHtml(missingFields.join('、'))}。
                  </div>
                  <button type="button" class="btn btn-sm" id="agent-goto-config-btn">前往全局配置与预设</button>
                </div>
              `
              : ''
          }

          ${
            conn.lastError
              ? `
                <div class="agent-banner is-error">
                  <div>
                    <strong>长连接错误：</strong><span class="is-mono">${escapeHtml(conn.lastError)}</span>
                  </div>
                </div>
              `
              : ''
          }

          <div class="agent-spec-grid">
            <div class="agent-spec-item">
              <span class="agent-spec-label">当前激活方案</span>
              <span class="agent-spec-value">${escapeHtml(profile.name)}</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">助理 appid</span>
              <span class="agent-spec-value is-mono">${escapeHtml(profile.assistant.appid || '未填写')}</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">轻推消息代理地址</span>
              <span class="agent-spec-value is-mono">${escapeHtml(profile.endpoints.socketUrl || '未填写')}</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">轻推 MCP Server 地址</span>
              <span class="agent-spec-value is-mono">${escapeHtml(profile.endpoints.mcpEndpoint || '未配置')}</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">共享大模型</span>
              <span class="agent-spec-value is-mono">${escapeHtml(profile.llm.model || '未配置')} (${escapeHtml(profile.llm.baseUrl || '未配置')})</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">建连时间</span>
              <span class="agent-spec-value is-mono">${escapeHtml(conn.connectedAt ? formatDateTime(conn.connectedAt) : '—')}</span>
            </div>
          </div>
        </section>

        <section class="agent-panel" aria-label="轻推 MCP 身份策略与令牌诊断">
          <div class="agent-panel-head">
            <div class="agent-head-main">
              <div class="agent-title-row">
                <h3>轻推 MCP 身份模式与令牌诊断</h3>
                <span class="badge">${escapeHtml(formatIdentityModeShort(settings.identityMode))}</span>
              </div>
              <p class="agent-subtitle">
                无状态 Streamable HTTP 调用轻推 MCP；群聊 <code>_meta["qingtui/channel_id"]</code> 仅在使用应用身份令牌时自动透传，使用用户身份令牌时绝不附加。
              </p>
            </div>
            <div class="agent-head-actions">
              <button
                type="button"
                class="btn btn-sm"
                id="agent-clear-app-token-btn"
                ${busyAction || !appTokenCache.cached ? 'disabled' : ''}
              >
                ${busyAction === 'clear-app-token' ? '清除中...' : '清除应用令牌缓存'}
              </button>
            </div>
          </div>

          <div class="agent-mode-grid" role="radiogroup" aria-label="MCP 身份模式">
            ${IDENTITY_MODE_OPTIONS.map((opt) => {
              const selected = settings.identityMode === opt.value;
              return `
                <button
                  type="button"
                  class="agent-mode-card ${selected ? 'is-selected' : ''}"
                  data-identity-mode="${opt.value}"
                  role="radio"
                  aria-checked="${selected ? 'true' : 'false'}"
                  ${busyAction ? 'disabled' : ''}
                >
                  <div class="agent-mode-card-head">
                    <span class="agent-mode-title">${escapeHtml(opt.title)}</span>
                    <span class="badge ${selected ? 'badge-active' : ''}">${escapeHtml(opt.badge)}</span>
                  </div>
                  <p class="agent-mode-desc">${escapeHtml(opt.desc)}</p>
                </button>
              `;
            }).join('')}
          </div>

          <div class="agent-token-split">
            <div class="agent-token-pane">
              <div class="agent-token-pane-head">
                <div class="agent-token-pane-title">
                  <span>最近入站 IM 用户身份令牌</span>
                  <span class="agent-token-code">event.user_token</span>
                </div>
                ${
                  lastUserToken
                    ? `<span id="agent-user-token-countdown" class="agent-countdown-chip ${countdownClass(userRemaining)}">${escapeHtml(formatCountdown(userRemaining))}</span>`
                    : '<span class="badge">尚未收到</span>'
                }
              </div>
              ${
                lastUserToken
                  ? `
                    <div class="agent-claims-grid">
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">sub</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(userClaims?.sub ?? '—')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">identity / entry</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(userClaims?.identity ?? '—')} / ${escapeHtml(userClaims?.entry ?? '—')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">app_id</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(userClaims?.app_id ?? '—')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">domain_id</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(userClaims?.domain_id ?? '—')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">来源会话</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(lastUserToken.sessionKey)}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">过期时间（exp）</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(lastUserToken.decoded?.expiresAt ? formatDateTime(lastUserToken.decoded.expiresAt) : '—')}</span>
                      </div>
                    </div>
                  `
                  : `
                    <div class="agent-token-empty">
                      收到携带 <code>event.user_token</code> 的单聊或群聊 @助理 事件后，将在此实时展示 JWT 解码 claims（sub、identity、entry、app_id、domain_id 与 exp 倒计时）。
                    </div>
                  `
              }
            </div>

            <div class="agent-token-pane">
              <div class="agent-token-pane-head">
                <div class="agent-token-pane-title">
                  <span>应用身份令牌缓存</span>
                  <span class="agent-token-code">client_credentials</span>
                </div>
                ${
                  appTokenCache.cached
                    ? `<span id="agent-app-token-countdown" class="agent-countdown-chip ${countdownClass(appRemaining)}">${escapeHtml(formatCountdown(appRemaining))}</span>`
                    : '<span class="badge">未缓存</span>'
                }
              </div>
              ${
                appTokenCache.cached
                  ? `
                    <div class="agent-claims-grid">
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">app_id / identity</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(appClaims?.app_id ?? profile.assistant.appid ?? '—')} / ${escapeHtml(appClaims?.identity ?? 'app')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">续取策略</span>
                        <span class="agent-claim-val">到期前 60 秒自动续取</span>
                      </div>
                      <div class="agent-claim-cell agent-claim-wide">
                        <span class="agent-claim-key">resource（MCP 地址）</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(appTokenCache.resource || '—')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">签发时间</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(appTokenCache.issuedAt ? formatDateTime(appTokenCache.issuedAt) : '—')}</span>
                      </div>
                      <div class="agent-claim-cell">
                        <span class="agent-claim-key">过期时间</span>
                        <span class="agent-claim-val is-mono">${escapeHtml(appTokenCache.expiresAt ? formatDateTime(appTokenCache.expiresAt) : '—')}</span>
                      </div>
                    </div>
                  `
                  : `
                    <div class="agent-token-empty">
                      当前尚未缓存应用身份令牌。切换为「优先用户身份，缺失回退应用身份」或「强制使用应用身份令牌」并触发 MCP 调用后，将自动向 OAuth <code>token_endpoint</code> 换取并缓存。
                    </div>
                  `
              }
            </div>
          </div>
        </section>

        <section class="agent-panel" aria-label="单聊流式回复策略">
          <div class="agent-panel-head">
            <div class="agent-head-main">
              <div class="agent-title-row">
                <h3>单聊流式回复</h3>
                <span class="badge ${settings.streamingEnabled ? 'badge-active' : ''}">
                  ${settings.streamingEnabled ? '已开启' : '已关闭（默认）'}
                </span>
              </div>
              <p class="agent-subtitle">
                开启后，单聊且入站事件同时具备提问 <code>msgId</code> 与 <code>senderAccountId</code>（<code>event.account_id</code>）时启用流式出站；关闭时与所有群聊场景继续使用普通文本或群引用回复。
              </p>
            </div>
            <div class="agent-head-actions">
              <label class="agent-switch">
                <input
                  type="checkbox"
                  id="agent-streaming-toggle"
                  ${settings.streamingEnabled ? 'checked' : ''}
                  ${busyAction ? 'disabled' : ''}
                />
                <span>${settings.streamingEnabled ? '已开启单聊流式回复' : '启用单聊流式回复'}</span>
              </label>
            </div>
          </div>

          <div class="agent-whitelist-bar">
            ${
              settings.streamingEnabled
                ? `
                  <span class="badge badge-active">流式已就绪</span>
                  <span class="agent-meta-piece">占位协议：<code>streamPlaceholder</code>（<code>chatType="5"</code>）</span>
                  <span class="agent-meta-piece">增量节流：<strong>700ms</strong> 串行合并（<code>status=1</code>）</span>
                  <span class="agent-meta-piece">空闲保活：<strong>15s</strong> 空分片</span>
                  <span class="agent-meta-piece">收尾 / 异常：<code>status=2</code> / <code>status=5</code>（首片前失败自动回退文本）</span>
                `
                : `
                  <span class="agent-meta-piece">
                    当前使用标准出站模式：单聊发送普通文本消息，群聊携带提问 <code>msgId</code> 自动发送引用消息（<code>type="ref"</code>）。
                  </span>
                `
            }
          </div>
        </section>

        <section
          class="agent-panel ${pendingAuthRequests.length > 0 ? 'is-pending-auth-active' : ''}"
          aria-label="挂起中的授权请求"
        >
          <div class="agent-panel-head">
            <div class="agent-head-main">
              <div class="agent-title-row">
                <h3>挂起中的授权请求</h3>
                <span class="badge ${pendingAuthRequests.length > 0 ? 'badge-warn' : ''}">
                  ${pendingAuthRequests.length} 条待处理
                </span>
              </div>
              <p class="agent-subtitle">
                调用轻推 MCP 返回 <code>USER_NOT_AUTHORIZED</code> 时立即发回授权链接并按原提问 <code>event_id</code> 挂起 2 小时；收到 <code>mcp_auth_result</code> 后自动用重签的用户身份令牌重试并续答。
              </p>
            </div>
            <div class="agent-head-actions">
              <button
                type="button"
                class="btn btn-sm btn-danger"
                id="agent-clear-all-pending-auth-btn"
                ${busyAction || pendingAuthRequests.length === 0 ? 'disabled' : ''}
              >
                ${busyAction === 'clear-all-pending-auth' ? '清理中...' : '清空全部授权请求'}
              </button>
            </div>
          </div>

          ${
            pendingAuthRequests.length === 0
              ? `
                <div class="agent-empty-state">
                  当前没有挂起中的授权请求。当单聊或群聊工具调用缺少用户授权时，系统会自动发送授权链接并在此跟踪待续答上下文与 2 小时剩余有效期。
                </div>
              `
              : `
                <div class="agent-table-wrap">
                  <table class="agent-session-table">
                    <thead>
                      <tr>
                        <th>场景与会话</th>
                        <th>原提问 event_id</th>
                        <th>待授权工具</th>
                        <th>提问预览</th>
                        <th>剩余有效期</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${pendingAuthRequests
                        .map((item) => {
                          const remaining = computeRemaining(item.expiresAtMs);
                          const toolsList =
                            Array.isArray(item.pendingTools) && item.pendingTools.length > 0
                              ? item.pendingTools
                              : (item.toolNames ?? []).map((name) => ({
                                  toolName: name,
                                  authUrl: null,
                                }));
                          return `
                            <tr>
                              <td>
                                <div class="agent-pending-meta">
                                  <span class="badge ${item.chatType === 'group' ? 'badge-group' : 'badge-direct'}">
                                    ${item.chatType === 'group' ? '群聊' : '单聊'}
                                  </span>
                                  <span class="is-mono">${escapeHtml(item.sessionKey)}</span>
                                </div>
                              </td>
                              <td class="is-mono">${escapeHtml(item.originalEventId)}</td>
                              <td>
                                <div class="agent-tool-chip-list">
                                  ${toolsList
                                    .map(
                                      (tool) => `
                                        <span class="agent-tool-chip">
                                          <span class="is-mono">${escapeHtml(tool.toolName)}</span>
                                          ${
                                            tool.authUrl
                                              ? `<a class="agent-auth-link-inline" href="${escapeAttr(tool.authUrl)}" target="_blank" rel="noopener noreferrer">授权链接</a>`
                                              : ''
                                          }
                                        </span>
                                      `,
                                    )
                                    .join('')}
                                </div>
                              </td>
                              <td class="agent-preview-cell">${escapeHtml(item.userTextPreview || '—')}</td>
                              <td>
                                <span
                                  class="agent-countdown-chip ${countdownClass(remaining)}"
                                  data-pending-auth-expires="${escapeAttr(item.expiresAtMs)}"
                                >
                                  ${escapeHtml(formatCountdown(remaining))}
                                </span>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  data-clear-pending-auth="${escapeAttr(item.originalEventId)}"
                                  ${busyAction ? 'disabled' : ''}
                                >
                                  清理
                                </button>
                              </td>
                            </tr>
                          `;
                        })
                        .join('')}
                    </tbody>
                  </table>
                </div>
              `
          }
        </section>

        <section class="agent-panel" aria-label="可见范围白名单策略">
          <div class="agent-panel-head">
            <div class="agent-head-main">
              <h3>可见范围白名单过滤</h3>
              <p class="agent-subtitle">
                默认关闭；开启后从开放平台同步助理可见范围（优先长连接 token，失败回退 /v1/token），首次同步成功前默认拒绝。
              </p>
            </div>
            <div class="agent-head-actions">
              <label class="agent-switch">
                <input
                  type="checkbox"
                  id="agent-whitelist-toggle"
                  ${settings.whitelistEnabled ? 'checked' : ''}
                  ${busyAction ? 'disabled' : ''}
                />
                <span>${settings.whitelistEnabled ? '已开启白名单过滤' : '已关闭（放行全部消息）'}</span>
              </label>
              <button
                type="button"
                class="btn btn-sm"
                id="agent-whitelist-refresh-btn"
                ${busyAction || !settings.whitelistEnabled ? 'disabled' : ''}
              >
                ${busyAction === 'whitelist-refresh' ? '同步中...' : '立即同步白名单'}
              </button>
            </div>
          </div>

          <div class="agent-whitelist-bar">
            ${
              settings.whitelistEnabled
                ? `
                  <span class="badge ${whitelist.synced ? 'badge-active' : 'badge-warn'}">
                    ${whitelist.synced ? '白名单已同步' : '未同步（默认拒绝）'}
                  </span>
                  <span class="agent-meta-piece">单聊准入：<strong>${whitelist.followerCount}</strong> 人</span>
                  <span class="agent-meta-piece">群聊准入：<strong>${whitelist.channelCount}</strong> 个</span>
                  <span class="agent-meta-piece">
                    令牌来源：${escapeHtml(formatTokenSource(whitelist.tokenSource))}
                  </span>
                  <span class="agent-meta-piece">
                    最近同步：${escapeHtml(whitelist.lastSyncedAt ? formatDateTime(whitelist.lastSyncedAt) : '尚未成功')}
                  </span>
                `
                : `
                  <span class="agent-meta-piece">
                    当前处于联调直通模式：所有单聊消息与群聊 @助理 消息都会进入大模型处理（群内非 @助理 普通消息仍自动忽略）。
                  </span>
                `
            }
          </div>

          ${
            settings.whitelistEnabled && whitelist.lastError
              ? `
                <div class="agent-banner is-error">
                  <div>
                    <strong>白名单同步失败：</strong><span class="is-mono">${escapeHtml(whitelist.lastError)}</span>
                  </div>
                </div>
              `
              : ''
          }
        </section>

        <section class="agent-panel" aria-label="活跃会话管理">
          <div class="agent-panel-head">
            <div class="agent-head-main">
              <div class="agent-title-row">
                <h3>活跃会话</h3>
                <span class="badge">${sessions.length} 个会话</span>
              </div>
              <p class="agent-subtitle">
                单聊按发送者隔离，群聊按「群 × 发送者」隔离，每会话保留最近 20 轮上下文并串行处理；也可在轻推内直接发送 <code>/reset</code> 清空当前会话。
              </p>
            </div>
            <div class="agent-head-actions">
              <button type="button" class="btn btn-sm" id="agent-refresh-btn" ${busyAction ? 'disabled' : ''}>
                刷新状态
              </button>
              <button
                type="button"
                class="btn btn-sm btn-danger"
                id="agent-clear-all-sessions-btn"
                ${busyAction || sessions.length === 0 ? 'disabled' : ''}
              >
                清空全部会话
              </button>
            </div>
          </div>

          ${
            sessions.length === 0
              ? `
                <div class="agent-empty-state">
                  当前没有活跃会话。建立长连接后，在轻推单聊直接给助理发消息，或在群聊中 @助理 提问，即可在此查看与管理会话上下文。
                </div>
              `
              : `
                <div class="agent-table-wrap">
                  <table class="agent-session-table">
                    <thead>
                      <tr>
                        <th>场景</th>
                        <th>会话标识</th>
                        <th>上下文轮数</th>
                        <th>最近提问预览</th>
                        <th>最近活跃时间</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${sessions
                        .map(
                          (session) => `
                            <tr>
                              <td>
                                <span class="badge ${session.chatType === 'group' ? 'badge-group' : 'badge-direct'}">
                                  ${session.chatType === 'group' ? '群聊' : '单聊'}
                                </span>
                              </td>
                              <td class="is-mono">${escapeHtml(session.sessionKey)}</td>
                              <td class="is-mono">${session.turnCount} / 20</td>
                              <td class="agent-preview-cell">${escapeHtml(session.lastUserPreview || '—')}</td>
                              <td class="is-mono">${escapeHtml(formatDateTime(session.lastMessageAt))}</td>
                              <td>
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  data-clear-session="${escapeAttr(session.sessionKey)}"
                                  ${busyAction ? 'disabled' : ''}
                                >
                                  清空会话
                                </button>
                              </td>
                            </tr>
                          `,
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>
              `
          }
        </section>
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    container.querySelector('#agent-goto-config-btn')?.addEventListener('click', () => {
      ctx.switchTab?.('config');
    });

    container.querySelector('#agent-connect-btn')?.addEventListener('click', async () => {
      busyAction = 'connect';
      render();
      try {
        status = await api.connectAgent();
        ctx.toast('助理长连接已建立');
      } catch (err) {
        ctx.toast(`建连失败：${err.message}`, true);
        await loadStatus(true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container.querySelector('#agent-disconnect-btn')?.addEventListener('click', async () => {
      busyAction = 'disconnect';
      render();
      try {
        status = await api.disconnectAgent();
        ctx.toast('已断开助理长连接');
      } catch (err) {
        ctx.toast(`断开失败：${err.message}`, true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container.querySelectorAll('[data-identity-mode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextMode = btn.dataset.identityMode;
        const currentMode = status?.settings?.identityMode ?? ctx.getActiveProfile()?.agentSettings?.identityMode;
        if (!nextMode || nextMode === currentMode) return;
        busyAction = 'identity-mode';
        render();
        try {
          status = await api.updateAgentSettings({ identityMode: nextMode });
          await ctx.reloadConfig();
          ctx.toast(`已切换 MCP 身份模式：${formatIdentityModeShort(nextMode)}`);
        } catch (err) {
          ctx.toast(`切换身份模式失败：${err.message}`, true);
          await loadStatus(true);
        } finally {
          busyAction = '';
          render();
        }
      });
    });

    container.querySelector('#agent-clear-app-token-btn')?.addEventListener('click', async () => {
      busyAction = 'clear-app-token';
      render();
      try {
        status = await api.clearAgentAppToken();
        ctx.toast('已清除应用身份令牌本地缓存');
      } catch (err) {
        ctx.toast(`清除缓存失败：${err.message}`, true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container.querySelector('#agent-streaming-toggle')?.addEventListener('change', async (e) => {
      const enabled = Boolean(e.target.checked);
      busyAction = 'streaming-settings';
      render();
      try {
        status = await api.updateAgentSettings({ streamingEnabled: enabled });
        await ctx.reloadConfig();
        ctx.toast(enabled ? '已开启单聊流式回复' : '已关闭单聊流式回复');
      } catch (err) {
        ctx.toast(`更新单聊流式回复开关失败：${err.message}`, true);
        await loadStatus(true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container
      .querySelector('#agent-clear-all-pending-auth-btn')
      ?.addEventListener('click', async () => {
        busyAction = 'clear-all-pending-auth';
        render();
        try {
          const res = await api.clearAgentPendingAuthRequests();
          if (status) {
            status = { ...status, pendingAuthRequests: res.pendingAuthRequests };
          }
          ctx.toast(`已清理全部挂起的授权请求（共 ${res.clearedCount} 条）`);
        } catch (err) {
          ctx.toast(`清理挂起授权请求失败：${err.message}`, true);
        } finally {
          busyAction = '';
          render();
        }
      });

    container.querySelectorAll('[data-clear-pending-auth]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const eventId = btn.dataset.clearPendingAuth;
        if (!eventId) return;
        busyAction = 'clear-one-pending-auth';
        render();
        try {
          const res = await api.clearAgentPendingAuthRequest(eventId);
          if (status) {
            status = { ...status, pendingAuthRequests: res.pendingAuthRequests };
          }
          ctx.toast(`已清理挂起的授权请求 ${eventId}`);
        } catch (err) {
          ctx.toast(`清理挂起授权请求失败：${err.message}`, true);
        } finally {
          busyAction = '';
          render();
        }
      });
    });

    container.querySelector('#agent-whitelist-toggle')?.addEventListener('change', async (e) => {
      const enabled = Boolean(e.target.checked);
      busyAction = 'settings';
      render();
      try {
        status = await api.updateAgentSettings({ whitelistEnabled: enabled });
        await ctx.reloadConfig();
        ctx.toast(enabled ? '已开启可见范围白名单过滤' : '已关闭可见范围白名单过滤');
      } catch (err) {
        ctx.toast(`更新白名单设置失败：${err.message}`, true);
        await loadStatus(true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container.querySelector('#agent-whitelist-refresh-btn')?.addEventListener('click', async () => {
      busyAction = 'whitelist-refresh';
      render();
      try {
        status = await api.refreshAgentWhitelist();
        if (status.whitelist?.lastError) {
          ctx.toast(`白名单同步失败：${status.whitelist.lastError}`, true);
        } else {
          ctx.toast(
            `白名单同步完成（单聊 ${status.whitelist?.followerCount ?? 0}，群聊 ${status.whitelist?.channelCount ?? 0}）`,
          );
        }
      } catch (err) {
        ctx.toast(`刷新白名单失败：${err.message}`, true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container.querySelector('#agent-refresh-btn')?.addEventListener('click', () => {
      void loadStatus(false);
    });

    container.querySelector('#agent-clear-all-sessions-btn')?.addEventListener('click', async () => {
      busyAction = 'clear-all';
      render();
      try {
        const res = await api.clearAgentSessions();
        if (status) {
          status = { ...status, sessions: res.sessions };
        }
        ctx.toast(`已清空全部会话（共 ${res.clearedCount} 个）`);
      } catch (err) {
        ctx.toast(`清空全部会话失败：${err.message}`, true);
      } finally {
        busyAction = '';
        render();
      }
    });

    container.querySelectorAll('[data-clear-session]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sessionKey = btn.dataset.clearSession;
        if (!sessionKey) return;
        busyAction = 'clear-one';
        render();
        try {
          const res = await api.clearAgentSession(sessionKey);
          if (status) {
            status = { ...status, sessions: res.sessions };
          }
          ctx.toast(`已清空会话 ${sessionKey}`);
        } catch (err) {
          ctx.toast(`清空会话失败：${err.message}`, true);
        } finally {
          busyAction = '';
          render();
        }
      });
    });
  }

  void loadStatus(true);

  return {
    render() {
      render();
      void loadStatus(true);
    },
    handleLiveEvent,
  };
}

function computeRemaining(expiresAtMs) {
  if (typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs)) return null;
  return Math.floor((expiresAtMs - Date.now()) / 1000);
}

function updateCountdownBadge(el, expiresAtMs) {
  if (!el || typeof expiresAtMs !== 'number') return;
  const remaining = computeRemaining(expiresAtMs);
  el.textContent = formatCountdown(remaining);
  el.classList.remove('is-live', 'is-warn', 'is-expired');
  const cls = countdownClass(remaining);
  if (cls) {
    el.classList.add(cls);
  }
}

function countdownClass(remaining) {
  if (remaining === null) return '';
  if (remaining <= 0) return 'is-expired';
  if (remaining < 60) return 'is-warn';
  return 'is-live';
}

function formatCountdown(remaining) {
  if (remaining === null) return '无 exp';
  if (remaining <= 0) return '已过期';
  const hours = Math.floor(remaining / 3600);
  const mins = Math.floor((remaining % 3600) / 60);
  const secs = remaining % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `剩余 ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  }
  return `剩余 ${pad(mins)}:${pad(secs)}`;
}

function formatIdentityModeShort(mode) {
  if (mode === 'im_user_with_app_fallback') return '优先用户身份，缺失回退应用身份';
  if (mode === 'app_only') return '强制使用应用身份令牌';
  return '仅用户身份令牌';
}

function formatTokenSource(source) {
  if (source === 'socket') return '长连接 token';
  if (source === 'openapi_fallback') return '/v1/token 回退';
  return '—';
}

function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso || '');
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function escapeAttr(value) {
  return escapeHtml(value);
}
