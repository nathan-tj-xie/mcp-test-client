/**
 * 控制台后端 API 客户端封装
 */
export async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!response.ok) {
    const message = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.payload = data;
    throw err;
  }

  return data;
}

export const api = {
  getConfig() {
    return requestJson('/api/config');
  },
  createProfile(payload) {
    return requestJson('/api/config/profiles', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  updateProfile(id, payload) {
    return requestJson(`/api/config/profiles/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  deleteProfile(id) {
    return requestJson(`/api/config/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  activateProfile(id) {
    return requestJson(`/api/config/profiles/${encodeURIComponent(id)}/activate`, {
      method: 'POST',
    });
  },
  applyPreset(id, preset) {
    return requestJson(`/api/config/profiles/${encodeURIComponent(id)}/apply-preset`, {
      method: 'POST',
      body: JSON.stringify({ preset }),
    });
  },
  getEventHistory(params = {}) {
    const query = new URLSearchParams();
    if (params.type) query.set('type', params.type);
    if (params.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return requestJson(`/api/events/history${qs ? `?${qs}` : ''}`);
  },
  clearEvents() {
    return requestJson('/api/events', { method: 'DELETE' });
  },
  openEventStream() {
    return new EventSource('/api/events');
  },
  getAgentStatus() {
    return requestJson('/api/agent/status');
  },
  connectAgent(profileId) {
    return requestJson('/api/agent/connect', {
      method: 'POST',
      body: JSON.stringify(profileId ? { profileId } : {}),
    });
  },
  disconnectAgent() {
    return requestJson('/api/agent/disconnect', {
      method: 'POST',
    });
  },
  updateAgentSettings(payload) {
    return requestJson('/api/agent/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  refreshAgentWhitelist() {
    return requestJson('/api/agent/whitelist/refresh', {
      method: 'POST',
    });
  },
  clearAgentAppToken() {
    return requestJson('/api/agent/app-token', {
      method: 'DELETE',
    });
  },
  clearAgentSessions() {
    return requestJson('/api/agent/sessions', {
      method: 'DELETE',
    });
  },
  clearAgentSession(sessionKey) {
    return requestJson(`/api/agent/sessions/${encodeURIComponent(sessionKey)}`, {
      method: 'DELETE',
    });
  },
  clearAgentPendingAuthRequests() {
    return requestJson('/api/agent/pending-auth', {
      method: 'DELETE',
    });
  },
  clearAgentPendingAuthRequest(eventId) {
    return requestJson(`/api/agent/pending-auth/${encodeURIComponent(eventId)}`, {
      method: 'DELETE',
    });
  },
  connectorListTools(profileId) {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return requestJson(`/api/connector/mcp/tools/list${qs}`, {
      method: 'POST',
    });
  },
  connectorCallTool(payload, profileId) {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return requestJson(`/api/connector/mcp/tools/call${qs}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  connectorGetChatHistory(profileId) {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return requestJson(`/api/connector/chat/history${qs}`);
  },
  connectorSendChatMessage(message, profileId) {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return requestJson(`/api/connector/chat/messages${qs}`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
  },
  connectorClearChatHistory(profileId) {
    const qs = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return requestJson(`/api/connector/chat/history${qs}`, {
      method: 'DELETE',
    });
  },
};
