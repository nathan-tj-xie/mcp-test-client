import { api } from './api.js';
import { createObservabilityPanel } from './panels/observability.js';
import { createAgentTab } from './tabs/agent.js';
import { createConfigTab } from './tabs/config.js';
import { createConnectorTab } from './tabs/connector.js';

const state = {
  activeProfileId: '',
  profiles: [],
  presets: [],
  activeTab: 'config',
  obsCollapsed: false,
};

const globalProfileSelect = document.querySelector('#global-profile-select');
const sseStatusPill = document.querySelector('#sse-status-pill');
const sseStatusText = document.querySelector('#sse-status-text');
const toggleObsBtn = document.querySelector('#toggle-obs-btn');
const workspaceBody = document.querySelector('#workspace-body');
const toastStack = document.querySelector('#toast-stack');

function toast(message, isError = false) {
  const el = document.createElement('div');
  el.className = `toast ${isError ? 'is-error' : ''}`;
  el.textContent = message;
  toastStack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3000);
}

function setSseStatus(status) {
  sseStatusPill.classList.remove('is-live', 'is-warn');
  if (status === 'live') {
    sseStatusPill.classList.add('is-live');
    sseStatusText.textContent = '实时观测已连接';
  } else if (status === 'reconnecting') {
    sseStatusPill.classList.add('is-warn');
    sseStatusText.textContent = '观测重连中';
  } else {
    sseStatusText.textContent = '观测连接中';
  }
}

function getActiveProfile() {
  return (
    state.profiles.find((p) => p.id === state.activeProfileId) ||
    state.profiles[0] ||
    null
  );
}

const ctx = {
  getState: () => state,
  getActiveProfile,
  reloadConfig,
  switchTab,
  toast,
  setSseStatus,
  onObservabilityEvent(event) {
    agentTab.handleLiveEvent?.(event);
  },
};

const configTab = createConfigTab(document.querySelector('#tab-config'), ctx);
const agentTab = createAgentTab(document.querySelector('#tab-agent'), ctx);
const connectorTab = createConnectorTab(document.querySelector('#tab-connector'), ctx);
createObservabilityPanel(document.querySelector('#observability-panel'), ctx);

function renderGlobalProfileSelector() {
  globalProfileSelect.innerHTML = state.profiles
    .map(
      (profile) =>
        `<option value="${escapeAttr(profile.id)}" ${profile.id === state.activeProfileId ? 'selected' : ''}>${escapeHtml(profile.name)}</option>`,
    )
    .join('');
}

function renderAllTabs() {
  renderGlobalProfileSelector();
  configTab.render();
  agentTab.render();
  connectorTab.render();
}

async function reloadConfig() {
  const data = await api.getConfig();
  state.activeProfileId = data.activeProfileId;
  state.profiles = data.profiles;
  state.presets = data.presets;
  renderAllTabs();
}

function switchTab(tabKey) {
  state.activeTab = tabKey;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tabKey));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('is-active', panel.id === `tab-${tabKey}`);
  });
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.dataset.tab);
  });
});

globalProfileSelect.addEventListener('change', async () => {
  const nextId = globalProfileSelect.value;
  if (!nextId || nextId === state.activeProfileId) return;
  try {
    const res = await api.activateProfile(nextId);
    await reloadConfig();
    configTab.selectProfile(res.profile.id);
    toast(`已切换激活方案为「${res.profile.name}」`);
  } catch (err) {
    toast(`切换方案失败：${err.message}`, true);
  }
});

toggleObsBtn.addEventListener('click', () => {
  state.obsCollapsed = !state.obsCollapsed;
  workspaceBody.classList.toggle('obs-collapsed', state.obsCollapsed);
  toggleObsBtn.setAttribute('aria-expanded', String(!state.obsCollapsed));
  toggleObsBtn.textContent = state.obsCollapsed ? '展开观测面板' : '收起观测面板';
});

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

reloadConfig().catch((err) => {
  toast(`加载配置失败：${err.message}`, true);
});
