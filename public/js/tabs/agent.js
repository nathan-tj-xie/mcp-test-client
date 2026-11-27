import { api } from '../api.js';

const SOCKET_STATUS_META = {
  disconnected: { label: '未连接', pillClass: '' },
  connecting: { label: '连接中', pillClass: 'is-warn' },
  connected: { label: '已连接', pillClass: 'is-live' },
  reconnecting: { label: '重连中', pillClass: 'is-warn' },
  error: { label: '连接异常', pillClass: 'is-error' },
};

/**
 * 「测试智能体」控制台工作区
 * 负责轻推助理长连接启停、连接状态与错误观测、可见范围白名单控制及活跃会话管理。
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
      event.type === 'outbound' ||
      event.type === 'system'
    ) {
      scheduleLiveRefresh();
    }
  }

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
                以当前激活方案的助理凭证接入轻推消息代理，接收单聊与群聊 @助理 消息并调用共享大模型回复。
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
              <span class="agent-spec-label">共享大模型</span>
              <span class="agent-spec-value is-mono">${escapeHtml(profile.llm.model || '未配置')} (${escapeHtml(profile.llm.baseUrl || '未配置')})</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">开放平台 REST 地址</span>
              <span class="agent-spec-value is-mono">${escapeHtml(conn.openUrl || profile.endpoints.openApiBaseUrl || '未填写')}</span>
            </div>
            <div class="agent-spec-item">
              <span class="agent-spec-label">建连时间</span>
              <span class="agent-spec-value is-mono">${escapeHtml(conn.connectedAt ? formatDateTime(conn.connectedAt) : '—')}</span>
            </div>
          </div>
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
