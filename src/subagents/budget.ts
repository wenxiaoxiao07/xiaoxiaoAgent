import type { NormalizedSubagentTask, SubagentResult } from "./types.js";

export interface DelegateBudgetOptions {
  /** 单次父运行最多派发多少个子任务，默认 8。 */
  maxTasks?: number;
  /** 所有子任务 maxSteps 之和的上限，默认 100。 */
  maxSteps?: number;
  /** 所有子任务实际耗时之和的上限，默认 15 分钟。 */
  maxDurationMs?: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * 单次父运行的成本预算。
 *
 * 预检用 task.maxSteps 之和做保守估算，避免“先跑一半再发现超支”。
 * consume 在整批子任务结束后调用一次，记录实际步数与耗时。
 */
export class DelegateBudget {
  private readonly maxTasks: number;
  private readonly maxSteps: number;
  private readonly maxDurationMs: number;
  private usedTasks = 0;
  private usedSteps = 0;
  private usedDurationMs = 0;

  constructor(
    options: DelegateBudgetOptions = {},
    env: NodeJS.ProcessEnv = process.env,
  ) {
    const pick = (value: number | undefined, fallback: number): number =>
      typeof value === "number" && Number.isFinite(value) && value >= 1
        ? Math.floor(value)
        : fallback;
    this.maxTasks = pick(options.maxTasks, positiveInt(env.NAMI_SUBAGENT_MAX_TASKS, 8));
    this.maxSteps = pick(options.maxSteps, positiveInt(env.NAMI_SUBAGENT_MAX_STEPS, 100));
    this.maxDurationMs = pick(
      options.maxDurationMs,
      positiveInt(env.NAMI_SUBAGENT_MAX_TIME_MS, 15 * 60_000),
    );
  }

  get usage(): { tasks: number; steps: number; durationMs: number } {
    return {
      tasks: this.usedTasks,
      steps: this.usedSteps,
      durationMs: this.usedDurationMs,
    };
  }

  /** null = 允许整批执行；否则返回以「未执行：」开头的拒绝文案。 */
  check(tasks: NormalizedSubagentTask[]): string | null {
    const plannedSteps = tasks.reduce((sum, task) => sum + task.maxSteps, 0);
    const nextTasks = this.usedTasks + tasks.length;
    if (nextTasks > this.maxTasks) {
      return (
        `未执行：本次运行已派发 ${this.usedTasks}/${this.maxTasks} 个子任务，` +
        `再派 ${tasks.length} 个会超出上限。请自己完成剩余工作，或在结论中说明还差什么。`
      );
    }
    if (this.usedSteps + plannedSteps > this.maxSteps) {
      return (
        `未执行：本次运行已用 ${this.usedSteps}/${this.maxSteps} 步，` +
        `本批计划最多 ${plannedSteps} 步，会超出预算。请自己完成剩余工作，或缩小任务范围。`
      );
    }
    if (this.usedDurationMs >= this.maxDurationMs) {
      return (
        `未执行：本次运行已用时 ${Math.round(this.usedDurationMs / 1000)} 秒，` +
        `达到 ${Math.round(this.maxDurationMs / 1000)} 秒上限。请自己完成剩余工作，或在结论中说明还差什么。`
      );
    }
    return null;
  }

  /** 整批结束后调用一次，累加实际消耗。 */
  consume(results: SubagentResult[]): void {
    this.usedTasks += results.length;
    this.usedSteps += results.reduce((sum, result) => sum + result.steps, 0);
    this.usedDurationMs += results.reduce((sum, result) => sum + result.durationMs, 0);
  }
}
