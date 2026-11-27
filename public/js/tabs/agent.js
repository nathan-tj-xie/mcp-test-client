/**
 * 「测试智能体」工作区模块入口
 * 后续由测试智能体工单在此模块内扩展长连接控制、MCP 身份模式切换与会话管理。
 */
export function createAgentTab(container, ctx) {
  function render() {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">尚未加载激活配置方案。</div>';
      return;
    }

    container.innerHTML = `
      <div class="workbench-placeholder">
        <h2>测试智能体工作台</h2>
        <p>
          当前基座已就绪，将使用下方激活方案中的助理凭证与模型参数接入轻推长连接、执行单聊与群聊 @助理 对话、调用轻推 MCP 并处理 IM 补授权自动续答。
        </p>
        <table class="kv-table">
          <tbody>
            <tr>
              <th>当前激活方案</th>
              <td>${escapeHtml(profile.name)}</td>
            </tr>
            <tr>
              <th>轻推消息代理地址</th>
              <td>${escapeHtml(profile.endpoints.socketUrl || '未配置')}</td>
            </tr>
            <tr>
              <th>轻推 MCP Server 地址</th>
              <td>${escapeHtml(profile.endpoints.mcpEndpoint || '未配置')}</td>
            </tr>
            <tr>
              <th>助理 appid</th>
              <td>${escapeHtml(profile.assistant.appid || '未填写（请前往「全局配置与预设」录入）')}</td>
            </tr>
            <tr>
              <th>共享大模型</th>
              <td>${escapeHtml(profile.llm.model || '未配置')} (${escapeHtml(profile.llm.baseUrl || '未配置')})</td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  }

  return { render };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
