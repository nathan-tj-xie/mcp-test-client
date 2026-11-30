# 轻推 MCP 测试客户端（mcp-test-client）

用于联调与验证**轻推 IM 长连接推送**、**轻推 MCP Server** 与**轻推 OAuth 连接器**全链路的本地测试客户端。启动后提供开箱即用的 Web 控制台，覆盖配置预设管理、IM 测试智能体、外部连接器调试及全链路实时观测。

> 本文档中的核心领域术语（如「助理」「测试智能体」「来源客户端」「连接器测试台」「应用身份」「用户身份」「授权请求」等）详见 [GLOSSARY.md](./GLOSSARY.md)。

---

## 核心功能

### 1. 全局配置与环境预设
- **多方案管理**：支持创建、切换、编辑与删除多套配置方案（Profile），本地原子持久化至 `.mcp-test-client/state.json`（文件权限 `0600`）。
- **内置环境预设**：提供 **QA**、**生产** 与 **自定义** 三种预设，一键填充轻推长连接、OpenAPI、OAuth Issuer 与 MCP Endpoint（默认 `/v2/mcp`），也支持自定义各 OAuth 端点。
- **统一凭证与模型配置**：集中管理**助理**凭证（`appid` / `appsecret`）、**来源客户端**凭证（`client_id` / `client_secret`、`scope`、`resource`、`redirect_uri`、`tokenAuthMethod`）以及 OpenAI 兼容大模型配置（`baseUrl`、`apiKey`、`model`、`systemPrompt`、`timeoutMs`）。

### 2. 测试智能体（IM 长连接联调）
- **长连接接入**：基于 `@qingtui/socket-sdk` 以**助理**身份接入轻推 IM 长连接，支持随时连接/断开、入站消息去重以及多会话历史查看与清理。
- **多身份调用模式**：
  - `im_user_only`：仅使用**用户身份**调用轻推 MCP。
  - `im_user_with_app_fallback`：优先使用**用户身份**，缺失时回退为**应用身份**。
  - `app_only`：仅使用**应用身份**（自动管理并支持手动清理**应用身份令牌**缓存）。
- **白名单与单聊流式回复**：支持企业/用户白名单开关与刷新；支持单聊场景下的流式回复（占位消息、节流更新与保活）。
- **缺权补授权闭环**：以**用户身份**调用 MCP 工具缺少权限时，自动挂起**授权请求**并返回**授权链接**，待用户同意授权后可继续完成调用。

### 3. 连接器测试台（外部 OAuth 连接器联调）
- **OAuth 2.0 + PKCE 全流程**：模拟**来源客户端**执行 OAuth/OIDC 元数据发现、生成**连接器入口链接**，并通过本地回调地址（默认 `/oauth/callback`）接收授权码换取**用户身份令牌**。
- **令牌生命周期调试**：支持令牌自动/手动刷新（Refresh）、令牌自省（Introspect）、令牌吊销（Revoke）与本地清理。
- **原始 MCP 工具调试面板**：使用当前**用户身份令牌**直接调用 `tools/list` 与 `tools/call`，支持缺权时展示**授权链接**并在补授权后一键重试。
- **连接器网页对话**：在控制台内直接通过 OpenAI 兼容大模型与轻推 MCP 工具进行多轮对话及外部补授权交互。

### 4. 全链路实时观测面板
- 通过 SSE（`GET /api/events`）实时推送全链路事件流，覆盖 8 类事件：`socket`、`inbound`、`token`、`mcp`、`llm`、`outbound`、`oauth`、`system`。
- 支持按事件类型筛选、关联 ID（`correlationId`）追踪与一键清空。

---

## 快速开始

### 环境要求
- Node.js 20+（推荐当前 LTS 或更高版本，使用原生 ESM 与 `fetch`）

### 安装与启动

```bash
# 1. 安装依赖
npm install

# 2. 编译 TypeScript
npm run build

# 3. 启动本地控制台服务
npm start
```

启动成功后，在浏览器访问默认控制台地址：

```text
http://127.0.0.1:38080
```

### 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 本地 HTTP 服务监听地址 |
| `PORT` | `38080` | 本地 HTTP 服务监听端口 |
| `STATE_FILE_PATH` | `.mcp-test-client/state.json` | 配置方案与连接器令牌的本地持久化文件路径 |

示例：

```bash
PORT=39090 npm start
```

---

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run build` | 使用 `tsc` 编译源码与测试到 `dist/` |
| `npm run typecheck` | 执行 TypeScript 类型检查（不输出产物） |
| `npm start` | 启动已编译的本地控制台服务（`dist/src/index.js`） |
| `npm test` | 编译并运行 `test/` 下的全量单元测试与集成测试 |

---

## 内置环境预设

| 预设 | Socket / OpenAPI | OAuth Issuer | MCP Endpoint |
| --- | --- | --- | --- |
| QA | `https://qaqtopen.qingtui.com` | `https://qaqtopen.qingtui.com/oauth-login` | `https://qaqtai.qingtui.com/v2/mcp` |
| 生产 | `https://open.qingtui.com` | `https://open.qingtui.com/oauth-login` | `https://ai.qingtui.com/v2/mcp` |
| 自定义 | 按需填写 | 按需填写 | 按需填写 |

> 连接器默认回调地址为 `http://127.0.0.1:38080/oauth/callback`（也可在配置中自定义路径，服务会自动匹配处理）。

---

## 目录结构

```text
.
├── public/                 # 前端控制台静态资源（原生 HTML / CSS / ES Modules）
│   ├── index.html
│   ├── js/                 # API 封装、标签页（config / agent / connector）与观测面板
│   └── styles/             # 样式 token、布局与组件样式
├── src/
│   ├── agent/              # 测试智能体：入站/出站、去重、会话、白名单、流式发送、挂起授权
│   ├── auth/               # 应用身份令牌缓存与 JWT 解析
│   ├── config/             # 环境预设与本地原子持久化配置存储
│   ├── connector/          # 连接器测试台：OAuth/PKCE、MCP 调试、网页对话与回调页
│   ├── llm/                # OpenAI 兼容大模型客户端、流式解析与工具调用循环
│   ├── mcp/                # 轻推 MCP 客户端封装（基于 @modelcontextprotocol/sdk）
│   ├── observability/      # 全链路事件总线与类型定义
│   ├── server/             # 原生 node:http 服务、路由与各模块 REST/SSE 接口
│   ├── socket/             # 轻推长连接适配器（基于 @qingtui/socket-sdk）
│   └── index.ts            # 服务启动入口
├── test/                   # 单元测试、集成测试与本地测试桩（helpers/）
├── GLOSSARY.md             # 领域术语表
└── package.json
```

---

## 安全提示

- `.mcp-test-client/state.json` 会保存本地配置的 `appsecret`、`client_secret`、`apiKey` 以及**用户身份令牌**，已默认加入 `.gitignore` 并以 `0600` 权限写入，请勿将其提交至代码仓库或分享给他人。
- 控制台默认仅监听回环地址 `127.0.0.1`，如需暴露至其他网卡地址，请自行评估本地网络访问安全。
