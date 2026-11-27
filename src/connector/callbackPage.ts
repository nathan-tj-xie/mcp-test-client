/**
 * 渲染本地 OAuth 回调结果的中文反馈页面
 * 支持在弹窗场景通过 window.opener.postMessage 通知控制台刷新，并提供一键返回/关闭按钮。
 */

export interface CallbackPageParams {
  status: 'success' | 'cancelled' | 'error';
  title: string;
  description: string;
  details?: Array<{ label: string; value: string }>;
  postMessagePayload?: Record<string, unknown>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderCallbackResultHtml(params: CallbackPageParams): string {
  const accentColor =
    params.status === 'success'
      ? '#0d9488'
      : params.status === 'cancelled'
        ? '#b45309'
        : '#b91c1c';
  const badgeBg =
    params.status === 'success'
      ? '#e6f7f5'
      : params.status === 'cancelled'
        ? '#fef3c7'
        : '#fee2e2';
  const badgeText =
    params.status === 'success'
      ? '授权成功'
      : params.status === 'cancelled'
        ? '已取消授权'
        : '授权失败';

  const detailRows = (params.details ?? [])
    .map(
      (item) => `
        <tr>
          <th>${escapeHtml(item.label)}</th>
          <td>${escapeHtml(item.value)}</td>
        </tr>
      `,
    )
    .join('');

  const messageJson = JSON.stringify({
    type: 'qingtui:oauth-callback',
    status: params.status,
    ...(params.postMessagePayload ?? {}),
  }).replaceAll('<', '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(params.title)} - 连接器测试台</title>
    <style>
      :root {
        --bg: #f3f5f8;
        --surface: #ffffff;
        --ink: #141b24;
        --muted: #526175;
        --border: #d8e0ea;
        --accent: ${accentColor};
        --badge-bg: ${badgeBg};
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: var(--bg);
        color: var(--ink);
        font-family: 'IBM Plex Sans', 'PingFang SC', 'Noto Sans SC', -apple-system, sans-serif;
      }
      .card {
        width: 100%;
        max-width: 560px;
        background: var(--surface);
        border: 1px solid var(--border);
        border-top: 3px solid var(--accent);
        border-radius: 6px;
        padding: 24px 28px;
      }
      .badge {
        display: inline-block;
        padding: 3px 10px;
        border-radius: 999px;
        background: var(--badge-bg);
        color: var(--accent);
        font-size: 12px;
        font-weight: 600;
        margin-bottom: 12px;
      }
      h1 {
        margin: 0 0 8px;
        font-size: 20px;
        line-height: 1.3;
      }
      p {
        margin: 0 0 18px;
        font-size: 14px;
        line-height: 1.6;
        color: var(--muted);
      }
      table {
        width: 100%;
        border-collapse: collapse;
        margin-bottom: 20px;
        font-size: 13px;
      }
      th, td {
        padding: 8px 10px;
        border-top: 1px solid var(--border);
        text-align: left;
        vertical-align: top;
      }
      th {
        width: 140px;
        color: var(--muted);
        font-weight: 500;
      }
      td {
        font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 12px;
        word-break: break-all;
      }
      .actions {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
      }
      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 34px;
        padding: 0 14px;
        border-radius: 4px;
        border: 1px solid #b8c4d4;
        background: #ffffff;
        color: var(--ink);
        font-size: 13px;
        font-weight: 500;
        text-decoration: none;
        cursor: pointer;
      }
      .btn-primary {
        background: #1d4ed8;
        border-color: #1d4ed8;
        color: #ffffff;
      }
    </style>
  </head>
  <body>
    <main class="card">
      <div class="badge">${escapeHtml(badgeText)}</div>
      <h1>${escapeHtml(params.title)}</h1>
      <p>${escapeHtml(params.description)}</p>
      ${detailRows ? `<table><tbody>${detailRows}</tbody></table>` : ''}
      <div class="actions">
        <a class="btn btn-primary" href="/">返回连接器测试台</a>
        <button type="button" class="btn" id="close-win-btn">关闭此窗口</button>
      </div>
    </main>
    <script>
      (function () {
        var payload = ${messageJson};
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(payload, window.location.origin);
          }
        } catch (err) {
          // 忽略跨窗口通知异常
        }
        var btn = document.getElementById('close-win-btn');
        if (btn) {
          btn.addEventListener('click', function () {
            window.close();
          });
        }
      })();
    </script>
  </body>
</html>`;
}
