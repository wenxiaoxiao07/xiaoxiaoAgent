import type {
  AgentEvent,
  TimelineNotice,
  TimelineStep,
  TimelineTool,
  TimelineTurn,
  ToolStatus,
} from "../types";

let turnCounter = 0;

/** 由用户消息开启一轮新的执行轨迹。 */
export function startTurn(text: string, hiddenUser = false): TimelineTurn {
  turnCounter += 1;
  return {
    id: `live-${Date.now()}-${turnCounter}`,
    user: text,
    ...(hiddenUser ? { hiddenUser: true } : {}),
    startedAt: Date.now(),
    steps: [],
    answer: "",
    notices: [],
    status: "running",
  };
}

export function toolStatusFromResult(result: string): ToolStatus {
  if (result.startsWith("重复调用")) return "blocked";
  if (result.startsWith("用户拒绝了这次操作") || result.includes("权限")) return "denied";
  if (
    result.startsWith("工具执行出错") ||
    result.startsWith("命令执行出错") ||
    result.startsWith("命令超时") ||
    result.startsWith("读取失败") ||
    result.startsWith("写入失败") ||
    result.startsWith("未知技能") ||
    result.startsWith("参数错误") ||
    result.startsWith("[MCP 工具返回错误]")
  ) {
    return "error";
  }
  return "ok";
}

function prettyArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2) ?? "";
  } catch {
    return "";
  }
}

function emptyStep(index: number): TimelineStep {
  return { index, thinking: "", tools: [], startedAt: Date.now() };
}

function lastStep(turn: TimelineTurn): TimelineStep | undefined {
  return turn.steps[turn.steps.length - 1];
}

function replaceLast(steps: TimelineStep[], step: TimelineStep): TimelineStep[] {
  return [...steps.slice(0, -1), step];
}

function pushNotice(turn: TimelineTurn, notice: Omit<TimelineNotice, "at">): TimelineTurn {
  return { ...turn, notices: [...turn.notices, { ...notice, at: Date.now() }] };
}

/** 模型开始新一步（step 事件），先建一个占位步骤。 */
export function applyStep(turn: TimelineTurn, index: number): TimelineTurn {
  const current = lastStep(turn);
  if (current && current.index === index) return turn;
  if (current && current.tools.length === 0 && !current.thinking) {
    return { ...turn, steps: replaceLast(turn.steps, { ...current, index }) };
  }
  return { ...turn, steps: [...turn.steps, emptyStep(index)] };
}

/** 模型输出：有工具调用时是一次「思考 + 行动」，没有工具调用时是最终答复。 */
export function applyAssistant(
  turn: TimelineTurn,
  content: string | null,
  calls: ReadonlyArray<{
    id: string;
    name: string;
    source?: "builtin" | "mcp";
    server?: string;
    tool?: string;
  }>,
): TimelineTurn {
  const text = content ?? "";

  if (calls.length === 0) {
    const current = lastStep(turn);
    const steps =
      current && current.tools.length === 0 && !current.thinking
        ? turn.steps.slice(0, -1)
        : turn.steps;
    return { ...turn, answer: text, steps };
  }

  let current = lastStep(turn);
  let steps = turn.steps;
  if (!current) {
    current = emptyStep(1);
    steps = [current];
  }
  const existing = new Map(current.tools.map((tool) => [tool.id, tool]));
  const tools: TimelineTool[] = calls.map(
    (call) =>
      existing.get(call.id) ?? {
        id: call.id,
        name: call.name,
        ...(call.source ? { source: call.source } : {}),
        ...(call.server ? { server: call.server } : {}),
        ...(call.tool ? { tool: call.tool } : {}),
        args: "",
        status: "pending",
      },
  );

  return {
    ...turn,
    steps: replaceLast(steps, { ...current, thinking: text, tools }),
  };
}

function addOrUpdateTool(
  turn: TimelineTurn,
  id: string,
  name: string,
  update: (tool: TimelineTool) => TimelineTool,
): TimelineTurn {
  let current = lastStep(turn);
  let steps = turn.steps;
  if (!current) {
    current = emptyStep(turn.steps.length + 1);
    steps = [...steps, current];
  }
  const index = current.tools.findIndex((tool) => tool.id === id);
  if (index >= 0) {
    const tools = current.tools.map((tool) => (tool.id === id ? update(tool) : tool));
    return { ...turn, steps: replaceLast(steps, { ...current, tools }) };
  }
  const tool: TimelineTool = update({
    id,
    name,
    args: "",
    status: "pending",
    startedAt: Date.now(),
  });
  return {
    ...turn,
    steps: replaceLast(steps, { ...current, tools: [...current.tools, tool] }),
  };
}

/** 工具即将执行：补上参数并标记为执行中。 */
export function applyToolStart(
  turn: TimelineTurn,
  id: string,
  name: string,
  args: Record<string, unknown>,
): TimelineTurn {
  return addOrUpdateTool(turn, id, name, (tool) => ({
    ...tool,
    args: prettyArgs(args),
    status: "running",
    startedAt: Date.now(),
  }));
}

/** 工具返回：挂上结果与耗时。 */
export function applyToolResult(
  turn: TimelineTurn,
  id: string,
  name: string,
  result: string,
): TimelineTurn {
  return addOrUpdateTool(turn, id, name, (tool) => ({
    ...tool,
    result,
    status: toolStatusFromResult(result),
    finishedAt: Date.now(),
    startedAt: tool.startedAt ?? Date.now(),
  }));
}

export function applyCompaction(
  turn: TimelineTurn,
  before: number,
  after: number,
  degraded: boolean,
): TimelineTurn {
  return pushNotice(turn, {
    kind: "compaction",
    text: `上下文已压缩：${before} → ${after} tokens${degraded ? "（降级摘要）" : ""}`,
  });
}

export function applyDone(turn: TimelineTurn, reply: string): TimelineTurn {
  if (turn.status !== "running") return turn;
  return {
    ...turn,
    answer: reply || turn.answer,
    status: "done",
    finishedAt: Date.now(),
  };
}

export function applyMaxSteps(turn: TimelineTurn): TimelineTurn {
  const withNotice = pushNotice(turn, {
    kind: "max_steps",
    text: "已达到最大步数，任务可能没有全部完成。",
  });
  if (withNotice.status !== "running") return withNotice;
  return { ...withNotice, status: "done", finishedAt: Date.now() };
}

/** 运行结束（成功 / 中断 / 失败）。 */
export function finishTurn(turn: TimelineTurn, ok: boolean, error?: string): TimelineTurn {
  if (ok) {
    if (turn.status !== "running") return turn;
    return { ...turn, status: "done", finishedAt: Date.now() };
  }
  if (turn.status !== "running") return turn;
  const message = error?.trim() || "未知错误";
  const aborted = message.includes("取消") || message.includes("abort");
  const withNotice = pushNotice(turn, {
    kind: aborted ? "info" : "error",
    text: aborted ? "已中断本次运行。" : `运行失败：${message}`,
  });
  return {
    ...withNotice,
    status: aborted ? "aborted" : "error",
    finishedAt: Date.now(),
  };
}

export function applyAgentEvent(turn: TimelineTurn, event: AgentEvent): TimelineTurn {
  switch (event.type) {
    case "step":
      return applyStep(turn, event.step);
    case "assistant":
      return applyAssistant(turn, event.content, event.toolCalls);
    case "tool_start":
      return applyToolStart(turn, event.toolCallId, event.name, event.args);
    case "tool_result":
      return applyToolResult(turn, event.toolCallId, event.name, event.result);
    case "compaction":
      return applyCompaction(turn, event.tokensBefore, event.tokensAfter, event.degraded);
    case "done":
      return applyDone(turn, event.reply);
    case "max_steps":
      return applyMaxSteps(turn);
    default:
      return turn;
  }
}

/* ---------------- 展示辅助 ---------------- */

export interface ToolDisplay {
  title: string;
  subtitle: string;
  kind: "read" | "write" | "shell" | "skill" | "mcp" | "delegate" | "plan" | "other";
}

function firstString(args: Record<string, unknown>): string {
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 把工具名 + 参数变成一眼能看懂的一行摘要。 */
export function describeTool(tool: TimelineTool): ToolDisplay {
  let args: Record<string, unknown> = {};
  try {
    args = tool.args ? (JSON.parse(tool.args) as Record<string, unknown>) : {};
  } catch {
    args = {};
  }

  if (tool.source === "mcp") {
    return {
      title: tool.tool ?? tool.name,
      subtitle: clip(tool.server ? `${tool.server} · ${firstString(args)}` : firstString(args), 90),
      kind: "mcp",
    };
  }
  if (tool.name === "read_file") {
    return { title: "读取文件", subtitle: String(args.path ?? ""), kind: "read" };
  }
  if (tool.name === "write_file") {
    return { title: "写入文件", subtitle: String(args.path ?? ""), kind: "write" };
  }
  if (tool.name === "run_shell") {
    return { title: "执行命令", subtitle: clip(String(args.command ?? ""), 90), kind: "shell" };
  }
  if (tool.name === "load_skill") {
    return { title: "加载技能", subtitle: String(args.name ?? ""), kind: "skill" };
  }
  if (tool.name === "delegate_task") {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [];
    return {
      title: tasks.length > 0 ? `派发 ${tasks.length} 个子任务` : "派发子任务",
      subtitle: clip(String(args.reason ?? ""), 90),
      kind: "delegate",
    };
  }
  if (tool.name === "update_plan") {
    return {
      title: "更新计划",
      subtitle: typeof args.revision === "number" ? `第 ${args.revision} 版` : "",
      kind: "plan",
    };
  }
  if (tool.name === "submit_plan") {
    return { title: "提交计划", subtitle: "", kind: "plan" };
  }
  return { title: tool.name, subtitle: clip(firstString(args), 90), kind: "other" };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 秒";
  if (ms < 1000) return "<1 秒";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}

export function formatToolDuration(tool: TimelineTool): string {
  if (!tool.startedAt || !tool.finishedAt) return "";
  const ms = tool.finishedAt - tool.startedAt;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
