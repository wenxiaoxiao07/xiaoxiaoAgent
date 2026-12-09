# Nami Agent

一个本地运行的智能体工作台：CLI + Web UI 共用同一套 Agent 循环、工具集与权限策略。
Agent 可以读取/写入工作区文件、执行命令、加载技能，也可以接入外部 **MCP Server** 扩展工具。

## 快速开始

要求：Node.js 20+、npm。Web 前端在 `web/` 下，首次使用先安装依赖。

```bash
npm install
npm run web:install
cp .env.example .env        # Windows: copy .env.example .env
# 在 .env 中填写 API_KEY（可选 BASE_URL / MODEL）
npm run web                 # http://127.0.0.1:5174
```

开发模式（前端热更新）：

```bash
npm run web          # 终端 1：后端
npm run web:dev      # 终端 2：Vite，默认 http://127.0.0.1:5173
```

生产模式直接访问后端端口，前端由 `web/dist` 提供。修改前端后执行：

```bash
npm run web:build
```

CLI 模式：`npm run agent`。

## Web UI

- 左侧：新建会话、按日期分组的历史会话；底部是 MCP 连接状态卡片。
- 右侧：对话流。每条用户消息下方会折叠展示这一轮的 Agent 执行轨迹：
  - 思考、工具调用、工具结果、耗时、错误状态；
  - 工具调用可展开查看参数与返回值；
  - 内置工具显示中文动作名，MCP 工具显示 `MCP` 徽标、`Server` 与原始工具名。
- 需要人工确认的工具会弹出确认框，支持“拒绝 / 允许一次”，并带 120 秒超时。
- 移动端侧栏为抽屉模式，顶部菜单按钮可打开。

## 工具与权限

所有工具（内置 + MCP）都注册进同一个 `ToolSet`，统一经过：

1. `preflight` 快速校验；
2. 硬规则（工作区路径、危险命令）——不可被人为放行；
3. 风险分级：
   - `safe`：只读/低风险，直接执行；
   - `confirm`：弹窗或终端确认；
   - `deny`：永久拒绝，不弹窗、不执行；
4. 结果截断（30k 字符，保留头尾）与异常兜底。

工具名规则：`^[a-zA-Z0-9_-]{1,64}$`。

## MCP 接入

实现细节与边界见 [docs/MCP.md](docs/MCP.md)。

### 配置文件

默认读取 `~/.nami-agent/mcp.json`（Windows 为 `%USERPROFILE%\.nami-agent\mcp.json`）。
也可以用环境变量 `NAMI_MCP_CONFIG` 指定**工作区之外**的绝对路径：

```bash
NAMI_MCP_CONFIG="C:\Users\me\.nami-agent\mcp.json" npm run web
```

> 安全限制：配置文件不能位于当前工作区内。配置里的 `command/args` 等价于任意进程启动权限，
> 不能让 Agent 通过写文件自行添加 MCP Server。

最小示例：

```json
{
  "version": 1,
  "servers": {
    "fetch": {
      "command": "uvx",
      "args": ["mcp-server-fetch"],
      "env": { "HTTP_PROXY": "http://127.0.0.1:7890" },
      "toolTimeoutMs": 60000,
      "tools": {
        "fetch": { "safety": "safe" }
      }
    }
  }
}
```

仓库根目录的 `mcp.example.json` 是完整示例，也可以直接复制到用户目录后删改。

字段：

| 字段 | 说明 |
| --- | --- |
| `type` | `stdio`（默认）或 `streamable-http` |
| `command` | stdio 必填，可执行文件；`npx`/`uvx` 也可用，但等同于信任其供应链 |
| `args` | stdio 启动参数 |
| `url` | HTTP 必填，Streamable HTTP 端点 |
| `headers` | HTTP 请求头，值支持 `${ENV}` 展开 |
| `env` | stdio 额外环境变量，会覆盖白名单值 |
| `cwd` | 子进程工作目录，默认当前项目目录，支持 `${WORKSPACE}` |
| `enabled` | 是否连接，默认 `true` |
| `timeoutMs` / `toolTimeoutMs` | 单次工具调用超时，默认 60000（范围 1s~300s） |
| `risk` | Server 级默认风险：`safe` / `confirm` / `deny` |
| `tools.allow` / `deny` | 只暴露 / 排除这些原始工具名；同时写时先取 allow 再排除 deny |
| `tools.risk.<name>` | 单个工具的风险覆盖 |
| `tools.<name>.safety` | 旧写法，等价于 `tools.risk.<name>`（显式 safety 优先） |
| `tools.<name>.description` | 覆盖工具描述，仍会保留 `[MCP:server]` 来源前缀 |

顶层也兼容设计稿的 `mcpServers` 写法（会打印一条 warning），但推荐用 `servers`。
设置 `NAMI_MCP_DISABLE=1` 可在不删配置的情况下禁用全部 MCP。

工具会以 `mcp_<server>_<tool>` 注册。例如 `fixture` Server 的 `echo` → `mcp_fixture_echo`。
Server 名与工具名会做规范化（非字母数字转 `_`），并保证不超过 64 字符、不与内置工具冲突；
不同 Server 规范化后撞名时，后注册的追加 `_2`、`_3`。

### 行为与限制

- **两种传输**：本地 stdio 与 Streamable HTTP（POST + JSON/SSE 响应）。
- **环境隔离**：stdio 子进程只继承白名单变量（PATH、HOME、临时目录、Windows 系统变量、代理/证书等），
  不会拿到 `DEEPSEEK_API_KEY` 等主进程密钥。
- **断线重连**：非主动关闭会按 1s / 2s / 5s 退避重连，最多 3 次；失败只影响该 Server。
- **运行前刷新**：每轮 Agent 运行开始前重新拉取 `tools/list`；运行中 `tools/list_changed` 会刷新目录，
  但当前这次运行仍使用启动时的快照，下一次运行生效。
- **工具权限**：MCP 工具默认 `confirm`。当前不支持对 MCP 工具“始终允许”，每次都会确认；
  只读工具可在配置里显式设为 `safe`。
- **连接失败隔离**：单个 Server 启动失败只影响它自己，其余 Server 与内置工具照常工作；
  已断开的 Server 的工具会从目录移除。
- **结果截断**：MCP 层先截到 100k 字符，随后与其他工具一样由 ToolSet 截到 30k（保留头尾）。
- **可观测**：前端左下角 MCP 卡片显示每个 Server 的状态；`GET /api/mcp` 返回脱敏后的状态快照。

## 目录结构

```
src/
  agent/           Agent 循环、系统提示、消息类型
  tools/           内置工具、ToolSet、注册表
  mcp/             MCP 配置、stdio/HTTP 传输、连接管理、ToolSet 适配
  permissions.ts   硬规则 + 风险分级 + 人工确认
  session/         会话/事件持久化与重放
  web/             HTTP/WS 服务、运行管理、时间线、审批
web/               React + Vite 前端
scripts/           各类自检脚本与 MCP fixture
docs/              设计与实现说明
```

## 自检

```bash
npx tsc --noEmit
npm run check:permissions
npm run check:tools
npm run check:session
npm run check:shell
npm run check:skills
npm run mcp:check   # 等价于 npm run check:mcp
```

`check:mcp` / `mcp:check` 覆盖：命名空间、分页、统一执行入口、safe/confirm/deny、环境隔离、超时、
`isError`、`tools/list_changed`、崩溃清理、shutdown、配置错误、工作区配置拒绝、
不支持的传输类型等。

## 安全提醒

- 只接入你信任的 MCP Server；`npx -y`/`uvx` 会在本机执行第三方代码。
- MCP 工具的参数与返回内容会进入模型上下文，可能包含提示注入，按不可信数据处理。
- 工作区之外的路径访问由硬规则拦截；MCP Server 自身的文件访问不受本项目沙箱限制，
  这是选择 Server 时的重要信任边界。
