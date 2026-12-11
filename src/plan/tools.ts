import type { ToolDef } from "../registry.js";
import type { PlanController, PlanUpdateMode } from "./controller.js";
import type { PlanStepInput } from "./types.js";

function asStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function parseSteps(value: unknown): PlanStepInput[] | null {
  if (!Array.isArray(value)) return null;
  const steps: PlanStepInput[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.title !== "string") return null;
    if (typeof record.acceptance !== "string") return null;
    steps.push({
      id: record.id,
      title: record.title,
      acceptance: record.acceptance,
      ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
      ...(asStringArray(record.files) ? { files: asStringArray(record.files) } : {}),
      ...(asStringArray(record.commands) ? { commands: asStringArray(record.commands) } : {}),
      ...(typeof record.risk === "string" ? { risk: record.risk } : {}),
      ...(asStringArray(record.dependsOn) ? { dependsOn: asStringArray(record.dependsOn) } : {}),
      ...(typeof record.status === "string"
        ? { status: record.status as PlanStepInput["status"] }
        : {}),
      ...(asStringArray(record.evidence) ? { evidence: asStringArray(record.evidence) } : {}),
      ...(typeof record.blockedReason === "string"
        ? { blockedReason: record.blockedReason }
        : {}),
      ...(typeof record.failureReason === "string"
        ? { failureReason: record.failureReason }
        : {}),
    });
  }
  return steps;
}

const STEPS_SCHEMA = {
  type: "array",
  description:
    "完整计划步骤列表（每次全量覆盖）。每个步骤必须有 id/title/acceptance/files；status 只能由服务端推进。",
  items: {
    type: "object",
    properties: {
      id: { type: "string", description: "稳定 id，如 s1" },
      title: { type: "string" },
      detail: { type: "string" },
      files: { type: "array", items: { type: "string" } },
      commands: { type: "array", items: { type: "string" } },
      acceptance: { type: "string", description: "可观察的验收标准" },
      risk: { type: "string" },
      dependsOn: { type: "array", items: { type: "string" } },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "completed", "failed", "blocked"],
        description: "仅在执行阶段更新步骤状态时填写",
      },
      evidence: { type: "array", items: { type: "string" } },
      blockedReason: { type: "string" },
      failureReason: { type: "string" },
    },
    required: ["id", "title", "acceptance"],
  },
};

/** 规划阶段/执行阶段共用的计划工具。 */
export function createPlanTools(controller: PlanController, mode: PlanUpdateMode): ToolDef[] {
  const update: ToolDef = {
    schema: {
      type: "function",
      function: {
        name: "update_plan",
        description:
          mode === "draft"
            ? "提交/更新完整计划。每次必须给出全部步骤；计划是草案，提交前不会有任何文件写入。"
            : "更新已批准计划的步骤状态与证据。不能修改标题、验收标准、文件、命令、依赖或增加/删除步骤。",
        parameters: {
          type: "object",
          properties: {
            planId: { type: "string", description: "已有计划时传当前 planId" },
            expectedRevision: { type: "integer", description: "已有计划时传当前 revision，防止覆盖" },
            goal: { type: "string" },
            assumptions: { type: "array", items: { type: "string" } },
            steps: STEPS_SCHEMA,
          },
          required: ["steps"],
        },
      },
    },
    risk: "safe",
    readOnly: true,
    mainOnly: true,
    run(args) {
      const steps = parseSteps(args.steps);
      if (!steps) return "参数错误：steps 必须是数组，且每项包含 id/title/acceptance";
      return controller.update(
        {
          ...(typeof args.planId === "string" ? { planId: args.planId } : {}),
          ...(typeof args.expectedRevision === "number"
            ? { expectedRevision: args.expectedRevision }
            : {}),
          ...(typeof args.goal === "string" ? { goal: args.goal } : {}),
          ...(asStringArray(args.assumptions) ? { assumptions: asStringArray(args.assumptions) } : {}),
          steps,
        },
        mode,
      );
    },
  };

  const submit: ToolDef = {
    schema: {
      type: "function",
      function: {
        name: "submit_plan",
        description:
          "提交计划等待用户批准。成功后本轮立即停止，不要继续调用工具或修改文件。",
        parameters: {
          type: "object",
          properties: {
            expectedRevision: { type: "integer", description: "当前计划 revision" },
          },
        },
      },
    },
    risk: "safe",
    readOnly: true,
    mainOnly: true,
    endsRun: true,
    run(args) {
      return controller.submit(
        typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
      );
    },
  };

  if (mode === "draft") return [update, submit];

  const replan: ToolDef = {
    schema: {
      type: "function",
      function: {
        name: "request_replan",
        description:
          "执行阶段发现计划不可行时使用：暂停执行并回到规划阶段，等待用户重新批准。不要用它来偷偷扩大范围。",
        parameters: {
          type: "object",
          properties: {
            reason: { type: "string", description: "为什么当前计划不可行" },
          },
          required: ["reason"],
        },
      },
    },
    risk: "safe",
    readOnly: true,
    mainOnly: true,
    endsRun: true,
    run(args) {
      return controller.requestReplan(typeof args.reason === "string" ? args.reason : "");
    },
  };
  return [update, replan];
}
