import { api } from '../api.js';

const ALL_TYPES = [
  'socket',
  'inbound',
  'token',
  'mcp',
  'llm',
  'outbound',
  'oauth',
  'system',
];

const MAX_DISPLAY_EVENTS = 500;

/**
 * 常驻可折叠「全链路实时观测面板」
 */
export function createObservabilityPanel(container, ctx) {
  let events = [];
  let activeType = 'all';
  let searchTerm = '';
  const expandedIds = new Set();
  let eventSource = null;

  function renderShell() {
    container.innerHTML = `
      <div class="obs-header">
        <div class="obs-header-left">
          <h2 class="obs-title">全链路实时观测</h2>
          <span id="obs-count" class="obs-header-meta">0 / ${MAX_DISPLAY_EVENTS}</span>
        </div>
        <div class="obs-header-actions">
          <button type="button" id="obs-clear-btn" class="btn btn-sm">清空记录</button>
        </div>
      </div>

      <div class="obs-drawer-body">
        <div class="obs-filters">
          <div class="obs-chip-row" role="group" aria-label="按事件类型筛选">
            <button type="button" class="obs-chip is-active" data-filter-type="all">全部</button>
            ${ALL_TYPES.map(
              (type) => `<button type="button" class="obs-chip" data-filter-type="${type}">${type}</button>`,
            ).join('')}
          </div>
          <input
            id="obs-search-input"
            class="obs-search"
            type="search"
            placeholder="按摘要、关联 ID 或载荷关键词筛选..."
            aria-label="筛选观测事件"
          />
        </div>
        <div id="obs-list" class="obs-list" role="log" aria-live="polite"></div>
      </div>
    `;

    container.querySelectorAll('[data-filter-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeType = btn.dataset.filterType;
        container.querySelectorAll('[data-filter-type]').forEach((chip) => {
          chip.classList.toggle('is-active', chip.dataset.filterType === activeType);
        });
        renderList();
      });
    });

    const searchInput = container.querySelector('#obs-search-input');
    searchInput?.addEventListener('input', () => {
      searchTerm = searchInput.value.trim().toLowerCase();
      renderList();
    });

    const clearBtn = container.querySelector('#obs-clear-btn');
    clearBtn?.addEventListener('click', async () => {
      try {
        await api.clearEvents();
        ctx.toast('已清空观测记录');
      } catch (err) {
        ctx.toast(`清空失败：${err.message}`, true);
      }
    });
  }

  function filteredEvents() {
    return events.filter((item) => {
      if (activeType !== 'all' && item.type !== activeType) {
        return false;
      }
      if (!searchTerm) return true;
      const haystack = `${item.summary} ${item.correlationId || ''} ${item.type} ${safeJson(item.payload)}`.toLowerCase();
      return haystack.includes(searchTerm);
    });
  }

  function renderList() {
    const countEl = container.querySelector('#obs-count');
    const listEl = container.querySelector('#obs-list');
    if (!listEl) return;

    if (countEl) {
      countEl.textContent = `${events.length} / ${MAX_DISPLAY_EVENTS}`;
    }

    const items = filteredEvents();
    if (items.length === 0) {
      listEl.innerHTML = `
        <div class="obs-empty">
          ${events.length === 0 ? '暂无实时观测事件，执行配置修改或链路调试后将在此实时显示。' : '当前筛选条件下无匹配事件。'}
        </div>
      `;
      return;
    }

    // 时间顺序正序展示（最新事件位于底部），便于按链路追踪阅读
    listEl.innerHTML = items
      .map((item) => {
        const isExpanded = expandedIds.has(item.id);
        const seqLabel = `#${String(item.seq).padStart(3, '0')}`;
        const timeLabel = formatTime(item.timestamp);
        const rawJson = safeJson(item);
        return `
          <article class="obs-item" data-event-id="${escapeAttr(item.id)}">
            <div class="obs-item-head" data-toggle-event="${escapeAttr(item.id)}">
              <div class="obs-item-main">
                <div class="obs-item-meta">
                  <span class="obs-seq">${seqLabel}</span>
                  <span class="obs-type-tag obs-type-${escapeAttr(item.type)}">${escapeHtml(item.type)}</span>
                  <span>${escapeHtml(timeLabel)}</span>
                  ${item.correlationId ? `<span title="关联标识">${escapeHtml(item.correlationId)}</span>` : ''}
                </div>
                <div class="obs-summary">${escapeHtml(item.summary)}</div>
              </div>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                data-copy-event="${escapeAttr(item.id)}"
                title="复制完整原始 JSON"
              >
                复制 JSON
              </button>
            </div>
            ${
              isExpanded
                ? `
                  <div class="obs-item-payload">
                    <div class="obs-payload-toolbar">
                      <span>原始观测载荷（JSON）</span>
                      <span>点击顶部收起</span>
                    </div>
                    <pre class="obs-json">${escapeHtml(rawJson)}</pre>
                  </div>
                `
                : ''
            }
          </article>
        `;
      })
      .join('');

    listEl.querySelectorAll('[data-toggle-event]').forEach((head) => {
      head.addEventListener('click', (e) => {
        if (e.target.closest('[data-copy-event]')) return;
        const id = head.dataset.toggleEvent;
        if (expandedIds.has(id)) {
          expandedIds.delete(id);
        } else {
          expandedIds.add(id);
        }
        renderList();
      });
    });

    listEl.querySelectorAll('[data-copy-event]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.copyEvent;
        const found = events.find((item) => item.id === id);
        if (!found) return;
        try {
          await copyText(safeJson(found));
          ctx.toast('已复制原始 JSON');
        } catch (err) {
          ctx.toast(`复制失败：${err.message}`, true);
        }
      });
    });

    listEl.scrollTop = listEl.scrollHeight;
  }

  function connectStream() {
    if (eventSource) {
      eventSource.close();
    }
    ctx.setSseStatus('connecting');
    eventSource = api.openEventStream();

    eventSource.onopen = () => {
      ctx.setSseStatus('live');
    };

    eventSource.onerror = () => {
      ctx.setSseStatus('reconnecting');
    };

    eventSource.addEventListener('snapshot', (e) => {
      const payload = JSON.parse(e.data);
      events = Array.isArray(payload.events) ? payload.events.slice(-MAX_DISPLAY_EVENTS) : [];
      ctx.setSseStatus('live');
      renderList();
    });

    eventSource.addEventListener('observability', (e) => {
      const event = JSON.parse(e.data);
      events.push(event);
      if (events.length > MAX_DISPLAY_EVENTS) {
        events.shift();
      }
      renderList();
      window.dispatchEvent(new CustomEvent('observability:event', { detail: event }));
      ctx.onObservabilityEvent?.(event);
    });

    eventSource.addEventListener('cleared', () => {
      events = [];
      expandedIds.clear();
      renderList();
    });
  }

  renderShell();
  connectStream();

  return {
    destroy() {
      eventSource?.close();
    },
  };
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso || '');
  return date.toTimeString().slice(0, 8) + '.' + String(date.getMilliseconds()).padStart(3, '0');
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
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
    .replaceAll('"', '&quot;');
}

function escapeAttr(value) {
  return escapeHtml(value);
}
