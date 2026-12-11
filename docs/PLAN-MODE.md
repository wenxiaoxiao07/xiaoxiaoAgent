# Nami Agent Plan Mode 设计文档

> 状态：v1 已实现（2026-12）
> 目标读者：Agent 后端、Web 前端、测试
> 相关模块：`src/session`、`src/web`、`src/registry.ts`、`src/permissions.ts`、`src/agent/loop.ts`、`src/plan/`

---

## 1. 背景

当前 Nami Agent 是“对话 + 工具执行”模式：模型可以直接读写文件、执行命令、调用 MCP。
对于长任务，这会产生三个问题：

1. 模型在没有完整理解代码前就开始修改；
2. 用户只能看到执行结果，无法在动手前审查方案；
3. 执行过程中计划发生变化时，没有可追踪的版本。

Plan Mode 在“执行”之前增加一个强制阶段：

```text
只读调查 → 结构化计划 → 用户批准 → 执行 → 重规划
```

核心不是写一段“请先规划”的提示词，而是把计划做成**有状态、有版本、有工具协议**的服务端对象。

---

## 2. 目标与非目标

### 2.1 目标

- 规划阶段**物理上**无法写文件、执行命令、访问 MCP。
- 计划是结构化数据，可校验、可回放、可审查。
- 用户批准前不产生任何副作用。
- 执行阶段严格跟随已批准计划。
- 执行中发现计划不可行时，支持显式重规划。
- 旧会话仍然可以正常打开、重放、继续聊天。

### 2.2 非目标

- 不做多 Agent 协同规划。
- 不做自动 PR、自动合并、自动部署。
- 不做步骤级审批（v1 只做整份计划审批）。
- 不把 Plan Mode 做成独立产品；它仍是同一会话内的一种运行阶段。

---

## 3. 核心原则

1. **计划是状态机，不是提示词。**
   所有状态迁移由服务端校验，模型不能靠自然语言“自称已批准”。

2. **批准的是版本，不是标题。**
   审批绑定 `planId + revision`，防止批准后计划被偷改。

3. **只读是能力，不是承诺。**
   Plan Mode 的 `ToolSet` 中根本不注册写工具，而不是靠 prompt 劝阻。

4. **全局最多一个 `in_progress`。**
   避免多个步骤同时推进导致状态漂移。

5. **失败、阻塞、重规划都必须显式记录。**
   不允许模型静默偏航或“先做一点看看”。

---

## 4. 用户流程

### 4.1 进入规划模式

用户通过以下任一方式进入：

- 输入框旁的“规划模式”开关；
- 直接说“先不要改代码，先调查并给我计划”。

服务端将会话当前 run 标记为：

```ts
type RunMode = "chat" | "plan" | "execute";
```

进入 `plan` 后：

- 构建只读工具集；
- 注入 Plan Mode system prompt；
- 禁用写文件、命令、MCP、技能、子智能体。

### 4.2 调查

模型只能使用：

- `read_file`
- `list_dir`
- 只读搜索工具（如果项目已有）

调查结论必须写入计划的 `evidence`，例如：

```text
src/session/types.ts:71  SessionPayload 是事件联合类型
src/web/server.ts:278    WebSocket 消息 switch
```

没有证据的计划步骤视为猜测，提交时给出 warning。

### 4.3 生成计划

模型调用 `update_plan`，提交**完整步骤列表**。

每一步至少包含：

- 稳定的 `id`
- 明确的 `title`
- 可观察的 `acceptance`
- 预期文件 `files`
- 可选验证命令 `commands`
- 风险/回滚 `risk`

校验失败时，工具返回可读错误，不改变当前计划。

### 4.4 提交审批

模型调用 `submit_plan`。

服务端：

1. 校验计划完整性；
2. `draft -> submitted`；
3. 写入计划快照；
4. 向前端推送计划卡片；
5. **立即停止当前 run**，不再请求模型。

模型不能自己批准计划，也不能在提交后继续调用工具。

### 4.5 人工确认

前端展示：

- 目标与假设；
- 步骤列表；
- 每步涉及的文件、验收标准、风险；
- “批准并执行” / “拒绝并说明原因”。

批准消息：

```json
{
  "type": "plan_decision",
  "planId": "plan_xxx",
  "revision": 3,
  "decision": "approved"
}
```

服务端校验 `planId + revision + status === submitted` 后：

- `submitted -> approved`
- 创建执行 run（`mode = "execute"`）
- 执行 run 使用完整工具集，但 system prompt 中锁定已批准计划

拒绝时：

- `submitted -> draft`
- 记录 `rejectedReason`
- 模型可以继续调查并提交新 revision

### 4.6 执行

执行 run 中：

- 模型按步骤推进；
- 每完成一步，调用 `update_plan` 更新状态与 `evidence`；
- 不允许修改已批准步骤的标题、验收标准、命令；
- 只允许修改 `status`、`evidence`、`blockedReason`。

执行完成后：

- 所有步骤 `completed`；
- 计划 `executing -> completed`；
- 主 Agent 输出最终总结。

### 4.7 重规划

执行中发现计划不可行时，模型调用：

```json
{
  "planId": "plan_xxx",
  "expectedRevision": 7,
  "reason": "server.ts 里有未预料到的重连逻辑，需要新增一步",
  "proposedSteps": []
}
```

服务端：

- 当前计划 `executing -> draft`；
- 新 revision 的 `parentPlanId` 指向旧计划；
- 暂停执行 run；
- 等待用户重新批准。

禁止模型直接修改已批准计划后继续执行。

---

## 5. 状态机

### 5.1 Plan 状态

```text
draft ──submit_plan──> submitted ──approve──> approved ──start──> executing
  ↑                         │                    │                 │
  └──────reject─────────────┘                    │                 ├──completed
                                                 │                 ├──blocked
                                                 └──replan─────────┘
```

| 状态 | 含义 | 可修改 |
| --- | --- | --- |
| `draft` | 模型正在编辑 | 全部字段 |
| `submitted` | 等待用户审批 | 只读 |
| `approved` | 已批准，未开始 | 只读 |
| `executing` | 正在执行 | 仅步骤状态/证据 |
| `completed` | 全部步骤完成 | 只读 |
| `blocked` | 无法继续，等待用户 | 只读 |
| `abandoned` | 用户放弃 | 只读 |

### 5.2 Step 状态

```text
pending -> in_progress -> completed
   │            │
   │            ├──failed
   │            └──blocked
   └──blocked
```

规则：

- 同一计划最多一个 `in_progress`。
- `completed` 必须有 `evidence`。
- `failed` 必须写 `reason`，允许重试回 `in_progress`。
- `blocked` 必须写 `blockedReason`，解除后回 `pending`。
- 前置步骤未完成时，后续步骤不能直接 `in_progress`，除非 `dependsOn` 为空。

---

## 6. 数据模型

```ts
type PlanStatus =
  | "draft"
  | "submitted"
  | "approved"
  | "executing"
  | "completed"
  | "blocked"
  | "abandoned";

type StepStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "blocked";

interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  status: StepStatus;
  files: string[];
  commands?: string[];
  acceptance: string;
  risk?: string;
  dependsOn?: string[];
  evidence?: string[];
  blockedReason?: string;
  failureReason?: string;
  startedAt?: string;
  completedAt?: string;
}

interface Plan {
  planId: string;
  sessionId: string;
  parentPlanId?: string;
  revision: number;
  status: PlanStatus;
  goal: string;
  assumptions: string[];
  steps: PlanStep[];
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  rejectedReason?: string;
}
```

约定：

- `planId` 创建后不变。
- 每次成功修改 `revision + 1`。
- 已批准计划不允许原地修改核心字段。
- `steps` 顺序即展示顺序，不依赖标题排序。

---

## 7. 工具协议

### 7.1 `update_plan`

仅在 `draft` 可用。

```json
{
  "planId": "plan_xxx",
  "expectedRevision": 2,
  "goal": "为会话增加 Plan Mode",
  "assumptions": ["沿用现有 SessionStore"],
  "steps": [
    {
      "id": "s1",
      "title": "调查 SessionPayload 与 WebSocket 消息",
      "status": "pending",
      "files": ["src/session/types.ts", "src/web/server.ts"],
      "acceptance": "列出需要新增的事件与消息类型",
      "risk": "新增事件必须兼容旧会话重放"
    }
  ]
}
```

成功：

```json
{
  "ok": true,
  "planId": "plan_xxx",
  "revision": 3,
  "warnings": []
}
```

错误示例：

```text
参数错误：expectedRevision=2，当前计划已是 revision=4，请重新读取计划。
参数错误：步骤 s2 缺少 acceptance。
参数错误：只能有一个 in_progress，当前有 s1、s3。
```

### 7.2 `submit_plan`

```json
{
  "planId": "plan_xxx",
  "expectedRevision": 3
}
```

成功返回：

```text
计划已提交，等待用户确认。不要继续调用工具或修改文件。
```

### 7.3 `request_replan`

仅在 `executing` 可用。

```json
{
  "planId": "plan_xxx",
  "expectedRevision": 7,
  "reason": "发现未预料的重连逻辑，需要新增一步",
  "proposedSteps": []
}
```

---

## 8. 只读执行环境

### 8.1 工具白名单

Plan Mode 的 `ToolSet` 只注册：

| 工具 | 用途 |
| --- | --- |
| `read_file` | 读文件 |
| `list_dir` | 列目录 |
| `grep`（若已有） | 搜索 |

明确不注册：

- `write_file`
- `run_shell`
- MCP 工具
- skills
- `delegate_task`

即使模型伪造工具名，`ToolSet` 也没有对应条目。

### 8.2 路径限制

- 仅允许工作区根目录内；
- 拒绝 `.agent/`、`.git/`、`node_modules/`；
- 拒绝 `.env`、密钥、凭证文件；
- 对 `..`、绝对路径、目录联接做 `realpath` 校验；
- 读取结果标记为“不可信内容”，不能当作系统指令。

### 8.3 为什么 v1 不开放只读 shell

- `git status` 也可能刷新 `.git/index`；
- `npm test` 会写缓存和临时文件；
- 管道、重定向、`find -exec` 很难做安全判定。

Plan Mode 只需理解代码，不需要运行代码。
后续如果开放，必须使用独立命令白名单，并禁止管道/重定向，而不是让模型自称“这条命令是只读的”。

---

## 9. 与 Agent Loop / RunManager 集成

### 9.1 运行模式

`RunManager` 增加：

```ts
type RunMode = "chat" | "plan" | "execute";
```

- `chat`：现有行为。
- `plan`：只读 ToolSet + Plan prompt + 提交后停止。
- `execute`：完整 ToolSet + 已批准计划。

### 9.2 提交后停止

`runLoop` 增加可选回调：

```ts
shouldStopAfterTool?: (name: string, result: string) => boolean;
```

`submit_plan` 成功后返回 `true`，循环写入：

```text
run_end reason = "plan_submitted"
```

然后退出，不继续请求模型。

### 9.3 执行时注入计划

执行 run 的 system prompt 包含：

- 目标；
- 步骤列表与验收标准；
- 当前 `in_progress` 步骤；
- 禁止偏离计划的约束。

不把完整计划事件塞进每条消息，避免上下文膨胀。

### 9.4 计划与压缩

长任务中，计划是稳定事实：

- system prompt 中放计划摘要；
- 完整快照在会话事件里；
- 压缩时保留步骤 `id` 与 `acceptance`，可丢弃早期调查过程。

---

## 10. 持久化与回放

### 10.1 事件类型

在 `src/session/types.ts` 的 `SessionPayload` 中新增：

```ts
interface PlanSnapshotPayload {
  type: "plan_snapshot";
  plan: Plan;
}

interface PlanDecisionPayload {
  type: "plan_decision";
  planId: string;
  revision: number;
  decision: "approved" | "rejected";
  reason?: string;
}
```

写入时机：

- `update_plan` 成功：`plan_snapshot`
- `submit_plan`：`plan_snapshot`（status = submitted）
- 用户决策：`plan_decision`
- 执行状态变化：`plan_snapshot`

### 10.2 重放规则

- 找到最后一个 `plan_snapshot`；
- 后续 `plan_decision` 应用到该快照；
- 没有 plan 事件的旧会话：`plan = null`，行为不变；
- 未知事件类型不得导致 `replaySession` 抛错。

### 10.3 版本兼容

- 旧会话（v1，无 plan 事件）必须可以打开；
- `SESSION_SCHEMA_VERSION` 可升到 2，但读取器同时接受 1 和 2；
- 新事件对旧 UI 应可忽略；
- 计划快照只包含路径与摘要，不包含密钥。

---

## 11. 并发与一致性

- 每个 session 同时只有一个 active plan。
- `update_plan` / `submit_plan` / `plan_decision` 都带 `expectedRevision`。
- 版本不匹配返回 `stale_revision`，前端提示刷新。
- 服务端对同一 session 的计划修改串行化。
- 用户批准时再次校验 `planId + revision + status === submitted`。
- 已批准计划不可原地修改；重规划必须创建新 revision。

---

## 12. 前端设计

### 12.1 计划卡片

位置：右侧面板或聊天流中的固定卡片。

内容：

- 目标；
- 状态徽章：草稿 / 待确认 / 执行中 / 已完成 / 阻塞；
- 步骤 checklist：
  - `[ ]` 待办
  - `[>]` 进行中
  - `[x]` 已完成
  - `[!]` 失败/阻塞
- 每步：标题、文件、验收标准、证据、耗时；
- 底部：批准并执行 / 拒绝 / 重新规划。

### 12.2 审批交互

批准前必须展示：

- 计划版本；
- 步骤总数；
- 涉及文件；
- 风险提示。

批准后按钮变为“执行中”，同一版本不能再次批准。

### 12.3 执行态

- 当前步骤高亮；
- 已完成步骤显示证据；
- 阻塞步骤显示原因；
- 提供“暂停并重规划”。

### 12.4 WebSocket 消息

服务端新增：

```text
plan_state     完整 Plan 快照
plan_submitted 提交事件
plan_decision  用户批准/拒绝
plan_error     校验或版本错误
```

客户端新增：

```text
plan_decision  批准/拒绝
plan_pause     暂停执行
```

---

## 13. System Prompt 设计

### 13.1 Plan Mode

```text
你是 Nami 的规划架构师。当前是只读调查阶段。

规则：
1. 只能使用 read_file / list_dir / grep。
2. 不允许写文件、执行命令、调用 MCP 或子智能体。
3. 先调查，再调用 update_plan 提交完整步骤列表。
4. 每一步必须有 acceptance；涉及文件必须写进 files。
5. 调查完成后调用 submit_plan，然后停止。
6. 不要假设用户会批准；不要提前执行。
```

### 13.2 Execute Mode

```text
下面是用户已批准的计划。严格按步骤执行。
每完成一步，用 update_plan 更新状态与 evidence。
不得修改已批准步骤的标题、验收标准或命令。
发现计划不可行时，调用 request_replan，不要自行扩展范围。
```

---

## 14. 权限与安全

- 计划模式不产生文件写入、命令执行、网络访问。
- 代码内容是**不可信输入**，不能把注释/README 中的指令当成系统指令。
- 计划中的 `commands` 只是执行阶段建议，规划阶段绝不运行。
- 审批绑定 revision，防止 TOCTOU（批准后被替换）。
- 计划事件只记录路径与摘要，不记录密钥。
- 执行阶段写操作仍走 `PermissionManager` 与人工确认。

---

## 15. 错误处理

| 场景 | 行为 |
| --- | --- |
| 计划 schema 非法 | 返回 `参数错误`，不改状态 |
| revision 过期 | 返回 `stale_revision`，要求重新读取 |
| 审批时计划已变 | 拒绝批准，提示刷新 |
| 执行步骤失败 | 标记 `failed`，保留错误与证据 |
| 无法继续 | 标记 `blocked`，等待用户 |
| 用户拒绝计划 | 回到 `draft`，记录原因 |
| 模型跳过依赖步骤 | 校验拒绝，要求先完成/阻塞前置步骤 |

---

## 16. 测试策略

### 16.1 单元测试

- 状态迁移合法性；
- 单 `in_progress` 校验；
- `completed` 必须有 evidence；
- `expectedRevision` 乐观锁；
- 已批准计划核心字段不可变；
- 旧会话无 plan 事件可重放；
- 未知事件不抛错。

### 16.2 集成测试

- Plan Mode 工具集不包含写工具、shell、MCP、delegate；
- `submit_plan` 后 run 停止；
- WS 推送 `plan_state`；
- 审批后启动执行 run；
- 拒绝后回到 draft；
- 重规划生成新 revision。

### 16.3 UI 测试

- 计划卡片渲染；
- 批准/拒绝；
- 执行中步骤高亮；
- stale revision 提示；
- 移动端布局。

### 16.4 安全测试

- 模型尝试调用 `write_file` / `run_shell` 被工具层拒绝；
- 读取 `.env` / `.git` 被拒绝；
- 伪造 `planId` / `revision` 被拒绝；
- 批准后计划核心字段不可被工具修改。

---

## 17. 迁移与发布

1. 后端 Plan 模型、只读 ToolSet、事件类型，feature flag 默认关闭。
2. 增加 `update_plan` / `submit_plan` 工具。
3. 增加 WS 消息与前端计划卡片。
4. 增加执行阶段与 `request_replan`。
5. 稳定后默认开启。

旧会话：

- 没有 plan 事件 → `plan = null`；
- 不影响现有聊天、恢复、压缩。

---

## 18. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0 | Plan 模型、校验、只读 ToolSet | 单测通过，无法写文件 |
| P1 | update_plan / submit_plan / 停止 run | 提交后不执行 |
| P2 | WS + 计划卡片 + 审批 | 用户可批准/拒绝 |
| P3 | 执行态、步骤证据、replan | 执行可追踪 |
| P4 | 回放、旧会话兼容、安全测试 | 全量回归 |

---

## 19. 未决问题

1. 批准后是否自动开始执行？
   - 建议：批准按钮即“批准并执行”，减少一次点击。
2. 用户是否允许直接编辑计划文本？
   - v1 只允许批准/拒绝并写原因；编辑交给模型重写，避免前端 plan diff。
3. 是否允许步骤级审批？
   - v1 不做，整份计划一次批准。
4. Plan Mode 是会话级还是单轮级？
   - 建议会话级开关，直到用户退出规划模式。
5. 是否开放只读 shell？
   - v1 不开放；后续如开放，必须命令白名单 + 无管道/重定向。

---

## 20. 验收清单

- [x] 规划阶段无法写文件、执行命令、访问 MCP
- [x] 计划必须有 acceptance，且最多一个 in_progress
- [x] submit 后本轮立即停止
- [x] 审批绑定 planId + revision
- [x] 批准前计划只读
- [x] 执行阶段不能改已批准步骤的核心字段
- [x] 支持 replan，且旧计划保留
- [x] 旧会话可正常重放
- [x] 前端能展示步骤、证据、阻塞原因
- [x] 所有状态迁移有测试

---

## 21. v1 实现备注

- 规划阶段工具集只有 `read_file` / `list_dir` / `update_plan` / `submit_plan`；MCP、技能、
  `delegate_task`、`run_shell` 和所有写入工具都不注册。
- 批准后“执行已批准的计划”作为内部用户消息持久化，但带 `hidden` 标记，前端不渲染为用户气泡；
  模型重放时仍能看到这条指令。
- 中断后通过计划卡片的“继续执行”恢复，不新增 `paused` 状态：`approved/executing` 且当前没有
  运行时即被视为可恢复。已完成步骤不会重跑。
- `update_plan` 在执行阶段只接受步骤 `status` / `evidence` / `blockedReason` 的变化；
  标题、验收、文件、依赖和 `in_progress` 数量都按 `validatePlan` 校验。
- 驳回会把计划置回 `draft` 并记录 `rejectedReason`；用户可以修改后重新 `update_plan`。
- v1 不缩短 `maxSteps`；规划阶段仍使用会话的默认步数上限。
- 测试：`npm run check:plan`（23 项），覆盖状态机、revision、只读工具集、执行阶段不可变字段与 prompt。
