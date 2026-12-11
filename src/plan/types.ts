/**
 * Plan Mode 的结构化计划。
 *
 * 计划是会话事件的一部分：每次成功修改都会写一条 plan_snapshot，
 * 审批状态/步骤状态都靠事件回放，不依赖进程内内存。
 */

export type PlanStatus =
  | "draft"
  | "submitted"
  | "approved"
  | "executing"
  | "completed"
  | "blocked"
  | "abandoned";

export type StepStatus = "pending" | "in_progress" | "completed" | "failed" | "blocked";

export interface PlanStep {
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

export interface Plan {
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

/** 模型提交的步骤输入：状态由服务端根据当前阶段决定，不接受模型自报 completed。 */
export interface PlanStepInput {
  id: string;
  title: string;
  detail?: string;
  files?: string[];
  commands?: string[];
  acceptance: string;
  risk?: string;
  dependsOn?: string[];
  status?: StepStatus;
  evidence?: string[];
  blockedReason?: string;
  failureReason?: string;
}

export interface PlanUpdateInput {
  planId?: string;
  expectedRevision?: number;
  goal?: string;
  assumptions?: string[];
  steps: PlanStepInput[];
}

const STEP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const STEP_STATUS = new Set<StepStatus>([
  "pending",
  "in_progress",
  "completed",
  "failed",
  "blocked",
]);

export function isStepStatus(value: unknown): value is StepStatus {
  return typeof value === "string" && STEP_STATUS.has(value as StepStatus);
}

/** 纯校验：返回错误列表，空数组表示通过。 */
export function validatePlan(plan: Plan, phase: "draft" | "submitted" | "executing"): string[] {
  const errors: string[] = [];
  if (!plan.goal.trim()) errors.push("goal 不能为空");
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    errors.push("至少需要一个步骤");
    return errors;
  }
  if (plan.steps.length > 40) errors.push("步骤不能超过 40 个");

  const ids = new Set<string>();
  const inProgress: string[] = [];
  for (const [index, step] of plan.steps.entries()) {
    const where = `步骤 ${index + 1}`;
    if (!STEP_ID_RE.test(step.id)) {
      errors.push(`${where} 的 id 不合法（只允许字母、数字、_、-，1~40 字符）`);
    }
    if (ids.has(step.id)) errors.push(`${where} 的 id 重复：${step.id}`);
    ids.add(step.id);
    if (!step.title?.trim()) errors.push(`${where} 缺少 title`);
    if (!step.acceptance?.trim()) errors.push(`${where} 缺少 acceptance`);
    if (!Array.isArray(step.files)) errors.push(`${where} 的 files 必须是数组`);
    if (!isStepStatus(step.status)) errors.push(`${where} 的 status 不合法`);
    if (step.status === "in_progress") inProgress.push(step.id || where);
    if (step.status === "completed" && (!step.evidence || step.evidence.length === 0)) {
      errors.push(`${where} 已完成，但缺少 evidence`);
    }
    if (step.status === "failed" && !step.failureReason?.trim()) {
      errors.push(`${where} 失败，但缺少 failureReason`);
    }
    if (step.status === "blocked" && !step.blockedReason?.trim()) {
      errors.push(`${where} 阻塞，但缺少 blockedReason`);
    }
  }

  if (inProgress.length > 1) {
    errors.push(`同一时间只能有一个 in_progress（当前：${inProgress.join(", ")}）`);
  }
  if (phase !== "executing" && inProgress.length > 0) {
    errors.push("提交审批前不能有 in_progress，请先把步骤设为 pending");
  }

  for (const step of plan.steps) {
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) errors.push(`步骤 ${step.id} 不能依赖自己`);
      else if (!ids.has(dep)) errors.push(`步骤 ${step.id} 依赖不存在的步骤 ${dep}`);
    }
  }

  return errors;
}

export function createEmptyPlan(sessionId: string, planId: string, now = new Date()): Plan {
  const ts = now.toISOString();
  return {
    planId,
    sessionId,
    revision: 0,
    status: "draft",
    goal: "",
    assumptions: [],
    steps: [],
    createdAt: ts,
    updatedAt: ts,
  };
}

/** 给模型看的紧凑计划摘要，避免把完整 JSON 塞进每次请求。 */
export function formatPlanForPrompt(plan: Plan): string {
  const icon: Record<StepStatus, string> = {
    pending: "[ ]",
    in_progress: "[>]",
    completed: "[x]",
    failed: "[!]",
    blocked: "[!]",
  };
  const lines = plan.steps.map((step, index) => {
    const extra =
      step.status === "blocked"
        ? `（阻塞：${step.blockedReason ?? ""}）`
        : step.status === "failed"
          ? `（失败：${step.failureReason ?? ""}）`
          : step.evidence && step.evidence.length > 0
            ? `（证据：${step.evidence.join("；")}）`
            : "";
    return `${index + 1}. ${icon[step.status]} ${step.title}\n   验收：${step.acceptance}${extra}`;
  });
  return [
    `计划 ${plan.planId}（revision ${plan.revision}，状态 ${plan.status}）`,
    `目标：${plan.goal}`,
    ...(plan.assumptions.length ? [`假设：${plan.assumptions.join("；")}`] : []),
    ...lines,
  ].join("\n");
}
