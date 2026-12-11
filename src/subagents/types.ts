/** 子智能体公共类型：explore 查资料，worker 改文件（run_shell 需显式开启）。 */

export type SubagentType = "explore" | "worker";

export type SubagentStatus = "completed" | "partial" | "needs_context" | "failed";

export interface SubagentTaskInput {
  /** 可选；不传时由编排器生成 explore-1 / worker-1。 */
  id?: string;
  type: SubagentType;
  goal: string;
  /** 已知信息 / 文件线索；子智能体看不到主对话，这里必须自包含。 */
  context?: string;
  /** 允许访问的项目内路径（相对项目根目录）；worker 必填。 */
  scope?: string[];
  /** worker 的验收标准。 */
  acceptance?: string;
  maxSteps?: number;
}

export interface NormalizedSubagentTask {
  id: string;
  type: SubagentType;
  goal: string;
  context: string;
  scope: string[];
  acceptance: string;
  maxSteps: number;
}

export interface DelegateArgs {
  /** 为什么需要派子智能体；会展示在确认弹窗里，便于用户判断成本。 */
  reason: string;
  tasks: SubagentTaskInput[];
}

export interface SubagentResult {
  id: string;
  type: SubagentType;
  status: SubagentStatus;
  summary: string;
  findings: string[];
  /** 只包含工具层确认成功的改动，模型自报内容不会混进来。 */
  changedFiles: string[];
  /** 模型在结论里自报的文件，仅供观察，不作为权威改动列表。 */
  reportedChangedFiles?: string[];
  tests: string[];
  openQuestions: string[];
  /** status=needs_context 时，希望主 Agent 补充的信息。 */
  neededContext: string[];
  steps: number;
  durationMs: number;
  tracePath?: string;
  error?: string;
  warnings?: string[];
}

export interface ParsedSubagentReply {
  status: SubagentStatus;
  summary: string;
  findings: string[];
  changedFiles: string[];
  tests: string[];
  openQuestions: string[];
  neededContext: string[];
  parseFallback: boolean;
}

/**
 * 子智能体默认不获得 run_shell。
 * shell 没有 OS 级路径沙箱，开了就只能靠 prompt 约束；显式设置
 * NAMI_SUBAGENT_SHELL=1 才启用，默认走“文件工具 + 主 Agent 验证”的安全路径。
 */
export function isSubagentShellEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.NAMI_SUBAGENT_SHELL === "1";
}

export const MAX_DELEGATE_TASKS = 4;
export const MAX_EXPLORE_CONCURRENCY = 3;
export const MAX_EXPLORE_STEPS = 10;
export const MAX_WORKER_STEPS = 20;
export const MAX_SUMMARY_CHARS = 4_000;
export const MAX_CONTEXT_CHARS = 8_000;
export const MAX_ACCEPTANCE_CHARS = 4_000;

/** 子智能体能拿到的内置工具白名单；MCP 默认不进入子工具集。 */
export const SUBAGENT_TOOL_ALLOWLIST: Record<SubagentType, ReadonlySet<string>> = {
  explore: new Set(["read_file", "list_dir"]),
  worker: new Set(["read_file", "list_dir", "write_file", "run_shell"]),
};

/**
 * 子 Agent 的工具准入：白名单 + shell 开关。
 * 单独抽出，测试可以不启动模型就验证策略。
 */
export function isSubagentToolAllowed(
  type: SubagentType,
  name: string,
  allowShell: boolean = isSubagentShellEnabled(),
): boolean {
  if (!SUBAGENT_TOOL_ALLOWLIST[type].has(name)) return false;
  if (name === "run_shell" && !allowShell) return false;
  return true;
}

export function clampSteps(type: SubagentType, value: unknown): number {
  const max = type === "explore" ? MAX_EXPLORE_STEPS : MAX_WORKER_STEPS;
  const n = typeof value === "number" ? Math.floor(value) : max;
  if (!Number.isFinite(n) || n < 1) return max;
  return Math.min(n, max);
}
