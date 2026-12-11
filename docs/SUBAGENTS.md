# 子智能体（explore / worker）

> 目标：让主 Agent 把“调查”和“实现”派发出去，子 Agent 只回结论，
> 避免中间步骤占满主对话上下文；同时不破坏现有的统一工具、权限和审批链路。

## 1. 分层

```
src/subagents/
  types.ts        常量、delegate_task 参数、子 Agent 结果契约
  prompt.ts       system/task/输出契约
  output.ts       解析 ```json 围栏、归一化状态与数组
  memory-store.ts 子 Agent 的临时事件存储（不落会话库）
  runtime.ts      子权限 + 子 ToolSet + runLoop，写独立 trace
  scheduler.ts    并行 explore / 串行 worker、scope 重叠检查
  delegate.ts     delegate_task 的 ToolDef
```

`delegate_task` 不是独立执行器，它是一个普通 `ToolDef`：

```text
delegate_task（主 ToolSet）
  → preflight 校验参数
  → 主权限 confirm
  → scheduler.runSubagentBatch
      → runtime.runSubagent（子权限、子 ToolSet、runLoop）
      → 结果 JSON
  → ToolSet 统一截断
```

子 Agent 的工具调用也走 `ToolSet.execute()`，因此权限、审批、结果截断没有第二条路径。

## 2. 角色与工具

| 类型 | 工具 | 默认步数 | 并行 |
| --- | --- | --- | --- |
| `explore` | `read_file` / `list_dir` | 10 | 最多 3 |
| `worker` | `read_file` / `list_dir` / `write_file`（`run_shell` 默认关闭） | 20 | 串行 |

一次最多 4 个任务；`explore` 不写文件，`worker` 必须提供 `scope`。
子 Agent 不继承 MCP、技能、`delegate_task`，只允许一层。

`run_shell` 默认不进入子工具集。原因是它没有 OS 级路径沙箱，`scope` 只能约束
文件工具；需要子 Agent 跑构建/测试时，显式设置 `NAMI_SUBAGENT_SHELL=1` 才启用，
此时仍逐条确认，但必须接受命令可绕过 scope 的残余风险。默认策略是：
worker 改文件，主 Agent 执行验证。

## 3. 隔离模型

- **对话隔离**：子 Agent 只收到 `system + task`，不继承主对话历史；主 Agent 只拿结构化结果。
- **上下文隔离**：子 Agent 的中间事件写入
  `.agent/subagents/<parent-session>/<child>.jsonl`，不写入主 session events。
- **权限隔离**：`PermissionManager.child()` 把 `allowedRoots` 收敛到 `scope`，
  `.agent/` 始终拒绝；`deny`/硬规则继续生效，不能扩权。
- **工具隔离**：按 allowlist 复制父工具定义，换成子权限；`mainOnly` 工具（如 `delegate_task`）
  不会进入子工具集。
- **审批隔离**：子工具需要确认时，确认框带子 Agent 来源；`autoApprove` 继承父配置，
  但不会把子权限扩大到父权限之外。

## 4. 结果契约

子 Agent 必须输出：

```json
{
  "status": "ok | need_context | failed",
  "summary": "结论",
  "findings": ["关键事实/文件:行号/风险点"],
  "tests": ["跑过的检查和结果"],
  "changedFiles": ["src/x.ts"],
  "openQuestions": ["仍需主 Agent 决定的问题"],
  "neededContext": ["status=need_context 时希望补充的信息"]
}
```

模型输出 `ok` / `need_context`，内部归一为 `completed` / `needs_context`；
其余未知状态统一按 `partial` 处理。`output.ts` 解析代码围栏；非 JSON 时降级为
`partial` 并保留原文。
`runtime.ts` 的 `changedFiles` 只来自工具层确认成功的 `write_file`；模型自报内容放在
`reportedChangedFiles`，不会混入权威改动列表。

子 Agent 在最后一步会收到一次“工具已关闭”的临时提示，用来强制输出最终 JSON；
这条提示不会写入会话消息或 trace，避免破坏消息序号与压缩索引。

## 5. 调度

- `explore` 用 `mapLimit(3)` 并行，`worker` 串行。
- 同批 `worker` 的 `scope` 重叠时仍会串行执行并返回 warning；建议父 Agent 拆成不同目录。
- 主 Agent 派发后仍会等待全部子任务结束，再继续主循环。
- 单次父运行有委派预算：默认 8 个任务、100 步（所有子任务 `maxSteps` 保守之和）、
  15 分钟；`delegate_task` 在确认前预检，超限直接返回 `未执行：...`，不会产生子 trace。
- 子任务并行只降低墙钟时间，不减少总 token；子结果仍进入主上下文。

## 6. 可观测

主轨迹的 `delegate_task` 卡片显示每个子任务的类型、状态、步数、耗时、
changedFiles 数量和 trace 文件名；完整事件在 `.agent/subagents/`。

## 7. 已知边界

- **`run_shell` 默认关闭，但启用后没有路径沙箱**：默认 worker 只有文件工具，
  主 Agent 负责验证；设置 `NAMI_SUBAGENT_SHELL=1` 后仍可通过 `cd ..`、绝对路径
  或脚本绕过 scope。生产环境应改用 Windows Job Object / 容器 / 受限账户做
  OS 级隔离，而不是只依赖 prompt。
- 父任务确认 `delegate_task` 后，子工具默认还会再次确认；`AGENT_AUTO_APPROVE=1`
  时子工具直接放行。
- 子 trace 目前不能从主 UI 展开，只能看文件名。
- `delegate_task` 的完整 JSON 超过 30k 会被 ToolSet 截断，前端解析可能降级为普通行。
