# nami-agent Web 控制台

本机单用户的 Web 前端 + 后端，复用 CLI 的会话、压缩、权限与技能能力。

## 启动

```bash
# 1) 安装前端依赖（只安装到 web/node_modules）
npm run web:install

# 2a) 开发模式：两个终端
npm run web          # 后端，http://127.0.0.1:5174
npm run web:dev      # 前端，http://127.0.0.1:5173（代理 /api 与 /ws 到 5174）

# 2b) 生产模式：构建后由后端直接托管
npm run web:build
npm run web          # 打开 http://127.0.0.1:5174
```

> `vite build` 需要 esbuild 子进程。如果在禁止子进程的环境（例如 DSH 沙箱）里执行，
> 会报 `Error: spawn EPERM`，请换到本机普通终端运行。

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NAMI_WEB_HOST` | `127.0.0.1` | 监听地址，默认只允许本机 |
| `NAMI_WEB_PORT` | `5174` | HTTP + WebSocket 端口 |
| `API_KEY` / `BASE_URL` / `MODEL` | 同 CLI | 模型配置，从 `.env` 读取 |

## 功能

- 侧栏按「今天 / 昨天 / 7 天内 / 30 天内 / 月份」分组展示历史会话，支持新建、切换与移动端抽屉。
- 对话区展示用户消息、助手答案（Markdown + 代码块复制），以及可折叠的**执行轨迹**：每一步的思考、工具调用（参数与结果）、压缩摘要、耗时与状态。
- 欢迎页提供快捷示例；`?session=<id>` 可直接深链到某个会话。
- 实时事件：每一步、工具调用（参数与结果卡片）、压缩摘要、完成/超限。
- 人工确认：`write_file`、`run_shell` 等会弹出确认框，支持允许一次 / 本会话允许 / 拒绝，可填写拒绝原因；120 秒未答复视为拒绝。
- 中断：运行中点击停止按钮发送 abort。
- 断线重连：前端以 600ms 起步、最长 5s 的退避重连，重连后自动刷新会话列表。
- 压缩摘要以独立卡片展示（`role: summary`）；工具结果不参与压缩切分点。

## WebSocket 协议

连接 `/ws`。

客户端 → 服务端：

```json
{"type":"list_sessions"}
{"type":"open_session","sessionId":"20261207-214220-884237"}
{"type":"send_message","sessionId":null,"text":"读取 package.json"}
{"type":"approval","requestId":"...","answer":"y","note":"可选原因"}
{"type":"abort"}
```

服务端 → 客户端：

- `hello {sessions}`：连接建立时推送。
- `sessions {sessions}`：会话列表（`id/title/updatedAt/messageCount`）。
- `session {sessionId,messages,pending,timeline}`：历史回放，`timeline` 为服务端整理好的执行轨迹（`id/user/startedAt/steps/answer/notices/status/finishedAt`）。
- `session_created {sessionId,requestedId}`：仅新建会话时。
- `run_started {sessionId,text}`。
- `agent_event {sessionId,event}`：`step / assistant / tool_start / tool_result / compaction / done / max_steps`。
- `approval_request {requestId,sessionId,name,args,rememberable,timeoutMs}`。
- `approval_result {requestId,answer}`。
- `run_finished {sessionId,ok,reply?,steps?,error?}`。
- `error {message}`。

## 安全边界

- 默认只绑定 `127.0.0.1`，无登录鉴权，**不要暴露到公网**。
- 所有工具调用仍然经过 `src/permissions.ts` 的三关（硬规则 → 风险分级 → 人工确认），Web 只是把「人工确认」从终端搬到弹窗。
- 会话数据在 `.agent/sessions/`（已 gitignore），可能包含文件内容，注意本机权限管理。
- 这是应用层权限门，不是沙箱；完整说明见 `SECURITY.md`。

## 结构

```
src/web/
  ws.ts          最小 RFC6455 WebSocket 服务端（无第三方依赖）
  approvals.ts   确认 Broker：120 秒超时、y/n/a、可取消
  run-manager.ts 全局串行执行器：每轮重新 open + replay + runLoop
  timeline.ts    把事件流整理成前端可直接渲染的执行轨迹
  server.ts      HTTP API + 静态文件 + WS 协议
web/
  src/App.tsx    WebSocket 状态机、会话切换、深链与自动滚动
  src/lib/       会话分组、轨迹 reducer 与格式化
  src/components/ Sidebar、ExecutionTrace、TurnView、Composer、
                 ApprovalDialog、Welcome、Markdown、Icon
  src/styles.css DeepSeek 风浅色主题与响应式布局
  vite.config.ts 开发代理与构建配置
```

## 校验

```bash
npx tsc --noEmit
npx tsc -p web/tsconfig.json --noEmit
```
