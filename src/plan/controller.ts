import { randomBytes } from "node:crypto";
import type { SessionEventSink } from "../session/types.js";
import {
  createEmptyPlan,
  isStepStatus,
  validatePlan,
  type Plan,
  type PlanStep,
  type PlanStepInput,
  type PlanUpdateInput,
} from "./types.js";

export type PlanUpdateMode = "draft" | "execute";

function newPlanId(): string {
  return `plan_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function clonePlan(plan: Plan): Plan {
  return JSON.parse(JSON.stringify(plan)) as Plan;
}

function normalizeStep(input: PlanStepInput, previous?: PlanStep): PlanStep {
  const status =
    input.status !== undefined && isStepStatus(input.status)
      ? input.status
      : (previous?.status ?? "pending");
  return {
    id: input.id,
    title: input.title,
    ...(input.detail !== undefined || previous?.detail
      ? { detail: input.detail ?? previous?.detail ?? "" }
      : {}),
    status,
    files: input.files ?? previous?.files ?? [],
    ...(input.commands !== undefined || previous?.commands
      ? { commands: input.commands ?? previous?.commands ?? [] }
      : {}),
    acceptance: input.acceptance,
    ...(input.risk !== undefined || previous?.risk
      ? { risk: input.risk ?? previous?.risk ?? "" }
      : {}),
    ...(input.dependsOn !== undefined || previous?.dependsOn
      ? { dependsOn: input.dependsOn ?? previous?.dependsOn ?? [] }
      : {}),
    ...(input.evidence !== undefined || previous?.evidence
      ? { evidence: input.evidence ?? previous?.evidence ?? [] }
      : {}),
    ...(input.blockedReason !== undefined || previous?.blockedReason
      ? { blockedReason: input.blockedReason ?? previous?.blockedReason }
      : {}),
    ...(input.failureReason !== undefined || previous?.failureReason
      ? { failureReason: input.failureReason ?? previous?.failureReason }
      : {}),
    ...(previous?.startedAt ? { startedAt: previous.startedAt } : {}),
    ...(previous?.completedAt ? { completedAt: previous.completedAt } : {}),
  };
}

/** 执行阶段的“不可变字段”：只允许改状态/证据/阻塞原因。 */
function assertOnlyExecutionFields(previous: Plan, next: Plan): string | null {
  if (previous.goal !== next.goal) return "执行阶段不能修改 goal";
  if (JSON.stringify(previous.assumptions) !== JSON.stringify(next.assumptions)) {
    return "执行阶段不能修改 assumptions";
  }
  if (previous.steps.length !== next.steps.length) return "执行阶段不能增删步骤";
  for (const [index, step] of next.steps.entries()) {
    const old = previous.steps[index];
    if (!old || old.id !== step.id) return `执行阶段不能修改步骤 ${index + 1} 的 id/顺序`;
    if (
      old.title !== step.title ||
      old.acceptance !== step.acceptance ||
      JSON.stringify(old.files) !== JSON.stringify(step.files) ||
      JSON.stringify(old.commands ?? []) !== JSON.stringify(step.commands ?? []) ||
      JSON.stringify(old.dependsOn ?? []) !== JSON.stringify(step.dependsOn ?? []) ||
      (old.risk ?? "") !== (step.risk ?? "")
    ) {
      return `执行阶段不能修改步骤 ${step.id} 的标题/验收/文件/命令/依赖/风险`;
    }
  }
  return null;
}

export class PlanController {
  private plan: Plan | undefined;

  constructor(
    private readonly store: SessionEventSink,
    private readonly sessionId: string,
    initial?: Plan,
    private readonly onChange?: (plan: Plan) => void,
  ) {
    this.plan = initial ? clonePlan(initial) : undefined;
  }

  get current(): Plan | undefined {
    return this.plan ? clonePlan(this.plan) : undefined;
  }

  private persist(plan: Plan): Plan {
    this.store.append({ type: "plan_snapshot", plan });
    this.plan = clonePlan(plan);
    this.onChange?.(this.current as Plan);
    return plan;
  }

  private touch(plan: Plan): Plan {
    return { ...plan, updatedAt: nowIso(), revision: plan.revision + 1 };
  }

  /** 草稿/执行阶段都通过这里改计划；执行阶段只允许状态类字段。 */
  update(input: PlanUpdateInput, mode: PlanUpdateMode): string {
    const now = nowIso();
    let next: Plan;
    let previous: Plan | undefined;

    if (!this.plan) {
      if (mode !== "draft") return "参数错误：执行阶段没有可更新的计划";
      if (!input.steps || input.steps.length === 0) return "参数错误：至少需要一个步骤";
      next = createEmptyPlan(this.sessionId, input.planId || newPlanId());
      next.goal = input.goal?.trim() ?? "";
      next.assumptions = input.assumptions ?? [];
      next.steps = input.steps.map((step) => normalizeStep(step));
      next.revision = 1;
    } else {
      previous = this.plan;
      if (mode === "draft") {
        if (this.plan.status !== "draft") {
          return `参数错误：计划当前状态是 ${this.plan.status}，只有 draft 可以编辑`;
        }
        if (input.planId && input.planId !== this.plan.planId) {
          return `参数错误：planId 不匹配（当前是 ${this.plan.planId}）`;
        }
        if (input.expectedRevision !== undefined && input.expectedRevision !== this.plan.revision) {
          return `参数错误：expectedRevision=${input.expectedRevision}，当前计划已是 revision=${this.plan.revision}，请重新读取计划。`;
        }
      } else if (this.plan.status !== "executing" && this.plan.status !== "approved") {
        return `参数错误：计划当前状态是 ${this.plan.status}，执行阶段不允许更新`;
      }

      const previousById = new Map(this.plan.steps.map((step) => [step.id, step]));
      next = {
        ...this.plan,
        goal: input.goal?.trim() ? input.goal.trim() : this.plan.goal,
        assumptions: input.assumptions ?? this.plan.assumptions,
        steps: input.steps.map((step) => normalizeStep(step, previousById.get(step.id))),
        revision: this.plan.revision + 1,
        updatedAt: now,
      };
    }

    if (mode === "execute" && previous) {
      const immutableError = assertOnlyExecutionFields(previous, next);
      if (immutableError) return `参数错误：${immutableError}`;
    }

    const errors = validatePlan(next, mode === "draft" ? "draft" : "executing");
    if (errors.length > 0) return `参数错误：${errors.join("；")}`;

    // 执行阶段允许把当前步骤标为进行中；完成时补时间。
    for (const step of next.steps) {
      const old = this.plan?.steps.find((item) => item.id === step.id);
      if (step.status === "in_progress" && !step.startedAt) step.startedAt = now;
      if (step.status === "completed" && !step.completedAt) step.completedAt = now;
      if (old && old.status !== step.status && step.status === "in_progress") {
        step.startedAt = now;
      }
    }

    if (next.steps.every((step) => step.status === "completed")) {
      next.status = "completed";
    }

    const saved = this.persist(next);
    return JSON.stringify({
      ok: true,
      planId: saved.planId,
      revision: saved.revision,
      status: saved.status,
    });
  }

  submit(expectedRevision?: number): string {
    if (!this.plan) return "参数错误：还没有计划，请先调用 update_plan";
    if (this.plan.status !== "draft") {
      return `参数错误：计划当前状态是 ${this.plan.status}，不能重复提交`;
    }
    if (expectedRevision !== undefined && expectedRevision !== this.plan.revision) {
      return `参数错误：expectedRevision=${expectedRevision}，当前计划已是 revision=${this.plan.revision}，请重新读取计划。`;
    }

    const withPending: Plan = {
      ...this.plan,
      status: "submitted",
      revision: this.plan.revision + 1,
      updatedAt: nowIso(),
      steps: this.plan.steps.map((step) =>
        step.status === "in_progress" ? { ...step, status: "pending" } : step,
      ),
    };
    const errors = validatePlan(withPending, "submitted");
    if (errors.length > 0) return `参数错误：${errors.join("；")}`;
    this.persist(withPending);
    return "计划已提交，等待用户确认。不要继续调用工具或修改文件。";
  }

  /** 用户批准；服务端调用，不暴露给模型。 */
  approve(planId: string, revision: number): string {
    if (!this.plan) return "计划不存在";
    if (this.plan.planId !== planId) return "计划 ID 不匹配，可能已被替换";
    if (this.plan.status !== "submitted") return `计划当前状态是 ${this.plan.status}，不能批准`;
    if (this.plan.revision !== revision) return "计划版本已变化，请刷新后重新审批";

    const approved: Plan = {
      ...this.plan,
      status: "approved",
      revision: this.plan.revision + 1,
      approvedAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.persist(approved);
    this.store.append({
      type: "plan_decision",
      planId,
      revision: approved.revision,
      decision: "approved",
    });
    return "approved";
  }

  reject(planId: string, revision: number, reason?: string): string {
    if (!this.plan) return "计划不存在";
    if (this.plan.planId !== planId) return "计划 ID 不匹配";
    if (this.plan.status !== "submitted") return `计划当前状态是 ${this.plan.status}，不能拒绝`;
    if (this.plan.revision !== revision) return "计划版本已变化，请刷新后重新审批";

    const rejected: Plan = {
      ...this.plan,
      status: "draft",
      revision: this.plan.revision + 1,
      rejectedReason: reason?.trim() || "用户拒绝了计划",
      updatedAt: nowIso(),
    };
    this.persist(rejected);
    this.store.append({
      type: "plan_decision",
      planId,
      revision: rejected.revision,
      decision: "rejected",
      ...(reason ? { reason } : {}),
    });
    return "rejected";
  }

  startExecution(): string {
    if (!this.plan) return "计划不存在";
    if (this.plan.status !== "approved") return `计划当前状态是 ${this.plan.status}，不能开始执行`;
    const executing: Plan = {
      ...this.plan,
      status: "executing",
      revision: this.plan.revision + 1,
      updatedAt: nowIso(),
    };
    this.persist(executing);
    return "executing";
  }

  /** 执行中发现计划不可行：回到 draft，等待用户重新批准。 */
  requestReplan(reason: string): string {
    if (!this.plan) return "参数错误：还没有计划";
    if (this.plan.status !== "executing") {
      return `参数错误：计划当前状态是 ${this.plan.status}，只有执行阶段可以重规划`;
    }
    if (!reason.trim()) return "参数错误：reason 不能为空";
    const draft: Plan = {
      ...this.plan,
      status: "draft",
      parentPlanId: this.plan.planId,
      revision: this.plan.revision + 1,
      updatedAt: nowIso(),
    };
    this.persist(draft);
    return "已切换到重规划：请根据 reason 修改步骤，然后调用 submit_plan 重新提交。";
  }
}
