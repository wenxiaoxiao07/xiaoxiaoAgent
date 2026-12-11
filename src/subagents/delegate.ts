import type OpenAI from "openai";
import type { PermissionManager } from "../permissions.js";
import type { ToolArgs, ToolDef, ToolSet } from "../registry.js";
import { DelegateBudget } from "./budget.js";
import { runSubagentBatch } from "./scheduler.js";
import {
  MAX_ACCEPTANCE_CHARS,
  MAX_CONTEXT_CHARS,
  MAX_DELEGATE_TASKS,
  clampSteps,
  type DelegateArgs,
  type NormalizedSubagentTask,
  type SubagentTaskInput,
} from "./types.js";

export interface DelegateDependencies {
  parentPermission: PermissionManager;
  parentTools: ToolSet;
  client: OpenAI;
  model: string;
  parentSessionId: string;
  signal?: AbortSignal;
  /** 测试或自定义运行可注入；不传则每个 ToolDef 内部创建一个。 */
  budget?: DelegateBudget;
}

interface NormalizeResult {
  ok: true;
  args: DelegateArgs;
  tasks: NormalizedSubagentTask[];
}
interface NormalizeError {
  ok: false;
  error: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalize(input: unknown): NormalizeResult | NormalizeError {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "参数必须是对象" };
  }
  const raw = input as Record<string, unknown>;
  const reason = str(raw.reason);
  if (!reason) return { ok: false, error: "reason 必须是非空字符串" };
  if (reason.length > 500) return { ok: false, error: "reason 不能超过 500 字符" };
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    return { ok: false, error: "tasks 必须是非空数组" };
  }
  if (raw.tasks.length > MAX_DELEGATE_TASKS) {
    return { ok: false, error: `一次最多派 ${MAX_DELEGATE_TASKS} 个子任务` };
  }

  const seen = new Set<string>();
  const tasks: NormalizedSubagentTask[] = [];
  for (let index = 0; index < raw.tasks.length; index++) {
    const item = raw.tasks[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `tasks[${index}] 必须是对象` };
    }
    const record = item as Record<string, unknown>;
    const type = record.type;
    if (type !== "explore" && type !== "worker") {
      return { ok: false, error: `tasks[${index}].type 必须是 explore 或 worker` };
    }
    const goal = str(record.goal);
    if (!goal) return { ok: false, error: `tasks[${index}].goal 必须是非空字符串` };
    if (goal.length > 2_000) return { ok: false, error: `tasks[${index}].goal 不能超过 2000 字符` };

    const context = str(record.context);
    if (context.length > MAX_CONTEXT_CHARS) {
      return { ok: false, error: `tasks[${index}].context 不能超过 ${MAX_CONTEXT_CHARS} 字符` };
    }

    const rawScope = record.scope;
    if (rawScope !== undefined && !Array.isArray(rawScope)) {
      return { ok: false, error: `tasks[${index}].scope 必须是字符串数组` };
    }
    const scope = Array.isArray(rawScope) ? rawScope.map((value) => str(value)).filter(Boolean) : [];
    if (type === "worker" && scope.length === 0) {
      return { ok: false, error: `tasks[${index}] 是 worker，必须提供 scope` };
    }

    const acceptance = str(record.acceptance);
    if (acceptance.length > MAX_ACCEPTANCE_CHARS) {
      return { ok: false, error: `tasks[${index}].acceptance 不能超过 ${MAX_ACCEPTANCE_CHARS} 字符` };
    }
    if (type === "worker" && !acceptance) {
      return { ok: false, error: `tasks[${index}] 是 worker，必须提供 acceptance 验收标准` };
    }

    const explicitId = str(record.id);
    const id = explicitId || `${type}-${index + 1}`;
    if (seen.has(id)) return { ok: false, error: `tasks[${index}].id 重复：${id}` };
    seen.add(id);

    const maxSteps = clampSteps(type, record.maxSteps);
    tasks.push({ id, type, goal, context, scope, acceptance, maxSteps });
  }

  return {
    ok: true,
    args: { reason, tasks: tasks as SubagentTaskInput[] },
    tasks,
  };
}

const DELEGATE_SCHEMA: ToolDef["schema"] = {
  type: "function",
  function: {
    name: "delegate_task",
    description:
      "把一个可独立自包含的任务派给子智能体，隔离它的中间上下文，只拿回结构化结论。explore 只能读文件/列目录（不跑命令），适合并行查代码/资料；worker 可在 scope 内写文件、跑命令，多个 worker 会串行执行。子智能体看不到主对话，且只允许一层，不能再派子智能体。只在确实有独立子任务、且收益大于开销时使用；每轮最多 4 个任务。",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "为什么需要派子智能体（成本/并行/上下文隔离的理由），会展示给用户确认",
        },
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: MAX_DELEGATE_TASKS,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "可选；不传自动生成，如 explore-1" },
              type: { type: "string", enum: ["explore", "worker"] },
              goal: { type: "string", description: "自包含的任务目标，子智能体看不到主对话" },
              context: { type: "string", description: "已知信息、文件线索、约束" },
              scope: {
                type: "array",
                items: { type: "string" },
                description: "允许访问的项目内相对路径；worker 必填，explore 可选",
              },
              acceptance: { type: "string", description: "验收标准；worker 必填" },
              maxSteps: { type: "integer", description: "步数上限，explore 最多 10，worker 最多 20" },
            },
            required: ["type", "goal"],
          },
        },
      },
      required: ["reason", "tasks"],
    },
  },
};

export function createDelegateTool(deps: DelegateDependencies): ToolDef {
  const budget = deps.budget ?? new DelegateBudget();
  return {
    schema: DELEGATE_SCHEMA,
    risk: "confirm",
    mainOnly: true,
    readOnly: false,
    // 子智能体（尤其 worker）可能已经改了文件；保守地视为有进展，
    // 否则主循环会把「派发后重新读取/验证」误判成没有状态变化。
    progress: true,

    preflight: (args: ToolArgs) => {
      const normalized = normalize(args);
      if (!normalized.ok) return `delegate_task 参数不合法：${normalized.error}`;
      return budget.check(normalized.tasks);
    },

    async run(args: ToolArgs) {
      const normalized = normalize(args);
      if (!normalized.ok) return `delegate_task 参数不合法：${normalized.error}`;

      // preflight 已检查过，这里再检查一次，避免直接调用 ToolDef 或两阶段之间状态变化。
      const rejection = budget.check(normalized.tasks);
      if (rejection) return rejection;

      const { results, warnings } = await runSubagentBatch(normalized.tasks, {
        parentPermission: deps.parentPermission,
        parentTools: deps.parentTools,
        client: deps.client,
        model: deps.model,
        parentSessionId: deps.parentSessionId,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      budget.consume(results);

      return JSON.stringify(
        {
          reason: normalized.args.reason,
          results,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        null,
        2,
      );
    },
  };
}
