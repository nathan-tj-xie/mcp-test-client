/**
 * 「连接器测试台」工作区模块入口
 * 后续由连接器测试台工单在此模块内扩展 OAuth 2.1 授权、令牌生命周期调试、原始 MCP 调用与网页对话。
 */
export function createConnectorTab(container, ctx) {
  function render() {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">尚未加载激活配置方案。</div>';
      return;
    }

    container.innerHTML = `
      <div class="workbench-placeholder">
        <h2>连接器测试台</h2>
        <p>
          当前基座已就绪，将模拟来源客户端构造连接器入口链接完成 OAuth 2.1 + PKCE 授权兑换用户身份令牌，并支持 JWT 解码、刷新轮换、撤销、原始 MCP 工具调用与网页模型对话。
        </p>
        <table class="kv-table">
          <tbody>
            <tr>
              <th>当前激活方案</th>
              <td>${escapeHtml(profile.name)}</td>
            </tr>
            <tr>
              <th>OAuth Issuer</th>
              <td>${escapeHtml(profile.endpoints.oauthIssuer || '未配置')}</td>
            </tr>
            <tr>
              <th>来源客户端 client_id</th>
              <td>${escapeHtml(profile.sourceClient.clientId || '未填写（请前往「全局配置与预设」录入）')}</td>
            </tr>
            <tr>
              <th>目标 MCP resource</th>
              <td>${escapeHtml(profile.sourceClient.resource || profile.endpoints.mcpEndpoint || '未配置')}</td>
            </tr>
            <tr>
              <th>本地回调 redirect_uri</th>
              <td>${escapeHtml(profile.sourceClient.redirectUri || '未配置')}</td>
            </tr>
            <tr>
              <th>已持久化用户身份令牌</th>
              <td>${profile.connectorTokens ? '已存在本地缓存令牌' : '暂无令牌'}</td>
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
