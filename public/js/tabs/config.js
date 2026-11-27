import { api } from '../api.js';

const PRESET_LABELS = {
  qa: 'QA',
  prod: '生产',
  custom: '自定义',
};

/**
 * 渲染「全局配置与预设」工作区
 */
export function createConfigTab(container, ctx) {
  let selectedProfileId = null;
  const revealedSecrets = new Set();

  function getSelectedProfile() {
    const { profiles, activeProfileId } = ctx.getState();
    if (!profiles.length) return null;
    const found = profiles.find((p) => p.id === selectedProfileId);
    if (found) return found;
    selectedProfileId = activeProfileId || profiles[0].id;
    return profiles.find((p) => p.id === selectedProfileId) || profiles[0];
  }

  function renderSecretField({ id, name, label, value, placeholder, hint }) {
    const revealed = revealedSecrets.has(id);
    return `
      <div class="field">
        <label for="${id}">${label}</label>
        <div class="secret-input-wrap">
          <input
            id="${id}"
            name="${name}"
            class="is-mono"
            type="${revealed ? 'text' : 'password'}"
            value="${escapeAttr(value)}"
            placeholder="${escapeAttr(placeholder || '')}"
            autocomplete="off"
          />
          <button
            type="button"
            class="btn btn-sm"
            data-toggle-secret="${id}"
            aria-pressed="${revealed ? 'true' : 'false'}"
          >
            ${revealed ? '隐藏' : '显示'}
          </button>
        </div>
        ${hint ? `<span class="field-hint">${hint}</span>` : ''}
      </div>
    `;
  }

  function render() {
    const { profiles, activeProfileId, presets } = ctx.getState();
    const profile = getSelectedProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">正在加载配置方案...</div>';
      return;
    }

    const isActive = profile.id === activeProfileId;
    const canDelete = profiles.length > 1;
    const hasOverrides = Boolean(
      profile.endpoints.authorizationEndpoint ||
        profile.endpoints.tokenEndpoint ||
        profile.endpoints.revocationEndpoint ||
        profile.endpoints.introspectionEndpoint,
    );

    container.innerHTML = `
      <div class="config-layout">
        <aside class="profile-rail" aria-label="配置方案列表">
          <div class="profile-rail-header">
            <h2 class="profile-rail-title">配置方案 (${profiles.length})</h2>
            <button type="button" class="btn btn-sm btn-primary" data-action="create-profile">
              新建方案
            </button>
          </div>
          <ul class="profile-list">
            ${profiles
              .map((item) => {
                const selected = item.id === profile.id;
                const active = item.id === activeProfileId;
                return `
                  <li>
                    <button
                      type="button"
                      class="profile-item ${selected ? 'is-selected' : ''}"
                      data-select-profile="${escapeAttr(item.id)}"
                    >
                      <span class="profile-item-top">
                        <span class="profile-item-name">${escapeHtml(item.name)}</span>
                        ${active ? '<span class="badge badge-active">已激活</span>' : ''}
                      </span>
                      <span class="profile-item-meta">
                        <span class="badge">${PRESET_LABELS[item.preset] || item.preset}</span>
                        <span>${item.assistant.appid ? `助理 ${escapeHtml(item.assistant.appid)}` : '未填写助理凭证'}</span>
                      </span>
                    </button>
                  </li>
                `;
              })
              .join('')}
          </ul>
        </aside>

        <form id="profile-editor-form" class="profile-editor">
          <div class="editor-header">
            <div class="editor-title-block">
              <h2>${escapeHtml(profile.name)}</h2>
              <p>所有配置与连接器令牌均持久化到本地忽略文件，重启后自动恢复</p>
            </div>
            <div class="editor-actions">
              ${
                isActive
                  ? '<span class="badge badge-active">当前激活方案</span>'
                  : `<button type="button" class="btn" data-action="activate-profile">设为激活方案</button>`
              }
              <button
                type="button"
                class="btn btn-danger"
                data-action="delete-profile"
                ${canDelete ? '' : 'disabled title="至少保留一套配置方案"'}
              >
                删除方案
              </button>
              <button type="submit" class="btn btn-primary">保存更改</button>
            </div>
          </div>

          <section class="form-section">
            <div class="form-section-head">
              <div>
                <h3 class="form-section-title">基础信息与环境预设</h3>
                <p class="form-section-desc">一键套用 QA、生产或自定义环境地址，可按需微调任意端点</p>
              </div>
              <div class="preset-bar" role="group" aria-label="环境预设">
                ${presets
                  .map(
                    (preset) => `
                      <button
                        type="button"
                        class="preset-btn ${profile.preset === preset.key ? 'is-active' : ''}"
                        data-apply-preset="${escapeAttr(preset.key)}"
                        title="${escapeAttr(preset.description)}"
                      >
                        ${escapeHtml(preset.label)}
                      </button>
                    `,
                  )
                  .join('')}
              </div>
            </div>

            <div class="field-grid">
              <div class="field field-full">
                <label for="cfg-name">配置方案名称</label>
                <input id="cfg-name" name="name" type="text" required value="${escapeAttr(profile.name)}" />
              </div>
              <div class="field">
                <label for="cfg-socketUrl">轻推消息代理地址（Socket）</label>
                <input id="cfg-socketUrl" name="socketUrl" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.socketUrl)}" placeholder="https://qaqtopen.qingtui.com" />
              </div>
              <div class="field">
                <label for="cfg-openApiBaseUrl">开放平台 REST 地址</label>
                <input id="cfg-openApiBaseUrl" name="openApiBaseUrl" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.openApiBaseUrl)}" placeholder="https://qaqtopen.qingtui.com" />
              </div>
              <div class="field">
                <label for="cfg-oauthIssuer">OAuth Issuer 地址</label>
                <input id="cfg-oauthIssuer" name="oauthIssuer" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.oauthIssuer)}" placeholder="https://qaqtopen.qingtui.com/oauth-login" />
              </div>
              <div class="field">
                <label for="cfg-mcpEndpoint">轻推 MCP Server 地址</label>
                <input id="cfg-mcpEndpoint" name="mcpEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.mcpEndpoint)}" placeholder="https://qaqtai.qingtui.com/mcp" />
              </div>
            </div>

            <details class="optional-overrides" ${hasOverrides ? 'open' : ''}>
              <summary>OAuth 端点手动覆盖（可选，留空时优先通过 .well-known 自动发现）</summary>
              <div class="field-grid">
                <div class="field">
                  <label for="cfg-authorizationEndpoint">authorization_endpoint</label>
                  <input id="cfg-authorizationEndpoint" name="authorizationEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.authorizationEndpoint)}" placeholder="留空自动发现" />
                </div>
                <div class="field">
                  <label for="cfg-tokenEndpoint">token_endpoint</label>
                  <input id="cfg-tokenEndpoint" name="tokenEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.tokenEndpoint)}" placeholder="留空自动发现" />
                </div>
                <div class="field">
                  <label for="cfg-revocationEndpoint">revocation_endpoint</label>
                  <input id="cfg-revocationEndpoint" name="revocationEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.revocationEndpoint)}" placeholder="留空自动发现" />
                </div>
                <div class="field">
                  <label for="cfg-introspectionEndpoint">introspection_endpoint</label>
                  <input id="cfg-introspectionEndpoint" name="introspectionEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.introspectionEndpoint)}" placeholder="留空自动发现" />
                </div>
              </div>
            </details>
          </section>

          <section class="form-section">
            <div class="form-section-head">
              <div>
                <h3 class="form-section-title">助理凭证（供测试智能体接入长连接与换取应用身份令牌）</h3>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label for="cfg-appid">助理 appid</label>
                <input id="cfg-appid" name="appid" class="is-mono" type="text" value="${escapeAttr(profile.assistant.appid)}" placeholder="输入轻推助理 appid" />
              </div>
              ${renderSecretField({
                id: 'cfg-appsecret',
                name: 'appsecret',
                label: '助理 appsecret',
                value: profile.assistant.appsecret,
                placeholder: '输入轻推助理 appsecret',
              })}
            </div>
          </section>

          <section class="form-section">
            <div class="form-section-head">
              <div>
                <h3 class="form-section-title">来源客户端凭证（供连接器测试台发起连接器授权）</h3>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label for="cfg-clientId">来源客户端 client_id</label>
                <input id="cfg-clientId" name="clientId" class="is-mono" type="text" value="${escapeAttr(profile.sourceClient.clientId)}" placeholder="输入预置来源客户端 client_id" />
              </div>
              ${renderSecretField({
                id: 'cfg-clientSecret',
                name: 'clientSecret',
                label: '来源客户端 client_secret',
                value: profile.sourceClient.clientSecret,
                placeholder: '输入预置来源客户端 client_secret',
              })}
              <div class="field">
                <label for="cfg-scope">请求 scope</label>
                <input id="cfg-scope" name="scope" class="is-mono" type="text" value="${escapeAttr(profile.sourceClient.scope)}" placeholder="mcp" />
              </div>
              <div class="field">
                <label for="cfg-tokenAuthMethod">令牌端点客户端认证方式</label>
                <select id="cfg-tokenAuthMethod" name="tokenAuthMethod">
                  <option value="client_secret_basic" ${profile.sourceClient.tokenAuthMethod === 'client_secret_basic' ? 'selected' : ''}>client_secret_basic (Basic Header)</option>
                  <option value="client_secret_post" ${profile.sourceClient.tokenAuthMethod === 'client_secret_post' ? 'selected' : ''}>client_secret_post (Form Body)</option>
                </select>
              </div>
              <div class="field">
                <label for="cfg-resource">目标 MCP resource（RFC 8707）</label>
                <input id="cfg-resource" name="resource" class="is-mono" type="url" value="${escapeAttr(profile.sourceClient.resource)}" placeholder="默认与轻推 MCP Server 地址一致" />
              </div>
              <div class="field">
                <label for="cfg-redirectUri">本地回调 redirect_uri</label>
                <input id="cfg-redirectUri" name="redirectUri" class="is-mono" type="url" value="${escapeAttr(profile.sourceClient.redirectUri)}" placeholder="http://127.0.0.1:38080/oauth/callback" />
              </div>
            </div>
          </section>

          <section class="form-section">
            <div class="form-section-head">
              <div>
                <h3 class="form-section-title">OpenAI 兼容模型配置（测试智能体与连接器测试台共享）</h3>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label for="cfg-llmBaseUrl">模型 API Base URL</label>
                <input id="cfg-llmBaseUrl" name="llmBaseUrl" class="is-mono" type="url" value="${escapeAttr(profile.llm.baseUrl)}" placeholder="https://api.openai.com/v1" />
              </div>
              ${renderSecretField({
                id: 'cfg-llmApiKey',
                name: 'llmApiKey',
                label: '模型 API Key',
                value: profile.llm.apiKey,
                placeholder: 'sk-...',
              })}
              <div class="field">
                <label for="cfg-llmModel">模型名称（model）</label>
                <input id="cfg-llmModel" name="llmModel" class="is-mono" type="text" value="${escapeAttr(profile.llm.model)}" placeholder="gpt-4o-mini" />
              </div>
              <div class="field">
                <label for="cfg-llmTimeoutMs">单次请求超时（毫秒）</label>
                <input id="cfg-llmTimeoutMs" name="llmTimeoutMs" class="is-mono" type="number" min="1000" max="600000" step="1000" value="${escapeAttr(String(profile.llm.timeoutMs))}" />
              </div>
              <div class="field field-full">
                <label for="cfg-llmSystemPrompt">系统提示词（systemPrompt）</label>
                <textarea id="cfg-llmSystemPrompt" name="llmSystemPrompt">${escapeHtml(profile.llm.systemPrompt)}</textarea>
              </div>
            </div>
          </section>
        </form>
      </div>
    `;

    bindEvents(profile);
  }

  function bindEvents(profile) {
    container.querySelectorAll('[data-select-profile]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedProfileId = btn.dataset.selectProfile;
        render();
      });
    });

    container.querySelectorAll('[data-toggle-secret]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inputId = btn.dataset.toggleSecret;
        const input = container.querySelector(`#${inputId}`);
        if (!input) return;
        const nextReveal = !revealedSecrets.has(inputId);
        if (nextReveal) {
          revealedSecrets.add(inputId);
          input.type = 'text';
          btn.textContent = '隐藏';
          btn.setAttribute('aria-pressed', 'true');
        } else {
          revealedSecrets.delete(inputId);
          input.type = 'password';
          btn.textContent = '显示';
          btn.setAttribute('aria-pressed', 'false');
        }
      });
    });

    const createBtn = container.querySelector('[data-action="create-profile"]');
    createBtn?.addEventListener('click', async () => {
      const name = window.prompt('请输入新配置方案名称：', `QA 方案 ${ctx.getState().profiles.length + 1}`);
      if (!name || !name.trim()) return;
      try {
        const res = await api.createProfile({ name: name.trim(), preset: 'qa' });
        selectedProfileId = res.profile.id;
        await ctx.reloadConfig();
        ctx.toast(`已新建配置方案「${res.profile.name}」`);
      } catch (err) {
        ctx.toast(`新建失败：${err.message}`, true);
      }
    });

    const activateBtn = container.querySelector('[data-action="activate-profile"]');
    activateBtn?.addEventListener('click', async () => {
      try {
        await api.activateProfile(profile.id);
        await ctx.reloadConfig();
        ctx.toast(`已激活配置方案「${profile.name}」`);
      } catch (err) {
        ctx.toast(`切换失败：${err.message}`, true);
      }
    });

    const deleteBtn = container.querySelector('[data-action="delete-profile"]');
    deleteBtn?.addEventListener('click', async () => {
      if (!window.confirm(`确定删除配置方案「${profile.name}」吗？该方案下保存的凭证与连接器令牌将一并移除。`)) {
        return;
      }
      try {
        const res = await api.deleteProfile(profile.id);
        selectedProfileId = res.activeProfileId;
        await ctx.reloadConfig();
        ctx.toast(`已删除配置方案「${profile.name}」`);
      } catch (err) {
        ctx.toast(`删除失败：${err.message}`, true);
      }
    });

    container.querySelectorAll('[data-apply-preset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const presetKey = btn.dataset.applyPreset;
        try {
          await api.applyPreset(profile.id, presetKey);
          await ctx.reloadConfig();
          ctx.toast(`已套用「${PRESET_LABELS[presetKey] || presetKey}」环境预设`);
        } catch (err) {
          ctx.toast(`套用预设失败：${err.message}`, true);
        }
      });
    });

    const form = container.querySelector('#profile-editor-form');
    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(form);
      const timeoutMs = Number.parseInt(String(fd.get('llmTimeoutMs') || '60000'), 10);

      const payload = {
        name: String(fd.get('name') || '').trim(),
        endpoints: {
          socketUrl: String(fd.get('socketUrl') || '').trim(),
          openApiBaseUrl: String(fd.get('openApiBaseUrl') || '').trim(),
          oauthIssuer: String(fd.get('oauthIssuer') || '').trim(),
          mcpEndpoint: String(fd.get('mcpEndpoint') || '').trim(),
          authorizationEndpoint: String(fd.get('authorizationEndpoint') || '').trim(),
          tokenEndpoint: String(fd.get('tokenEndpoint') || '').trim(),
          revocationEndpoint: String(fd.get('revocationEndpoint') || '').trim(),
          introspectionEndpoint: String(fd.get('introspectionEndpoint') || '').trim(),
        },
        assistant: {
          appid: String(fd.get('appid') || '').trim(),
          appsecret: String(fd.get('appsecret') || ''),
        },
        sourceClient: {
          clientId: String(fd.get('clientId') || '').trim(),
          clientSecret: String(fd.get('clientSecret') || ''),
          scope: String(fd.get('scope') || 'mcp').trim() || 'mcp',
          resource: String(fd.get('resource') || '').trim(),
          redirectUri: String(fd.get('redirectUri') || '').trim(),
          tokenAuthMethod: String(fd.get('tokenAuthMethod') || 'client_secret_basic'),
        },
        llm: {
          baseUrl: String(fd.get('llmBaseUrl') || '').trim(),
          apiKey: String(fd.get('llmApiKey') || ''),
          model: String(fd.get('llmModel') || '').trim(),
          systemPrompt: String(fd.get('llmSystemPrompt') || ''),
          timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 60000,
        },
      };

      try {
        await api.updateProfile(profile.id, payload);
        await ctx.reloadConfig();
        ctx.toast('已保存更改');
      } catch (err) {
        ctx.toast(`保存失败：${err.message}`, true);
      }
    });
  }

  return {
    render,
    selectProfile(id) {
      selectedProfileId = id;
      render();
    },
  };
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
