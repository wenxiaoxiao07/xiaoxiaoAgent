import path from "node:path";
import type OpenAI from "openai";
import type { PermissionManager } from "../permissions.js";
import type { ToolSet } from "../registry.js";
import { pruneTraces, runSubagent, safeSegment } from "./runtime.js";
import {
  MAX_EXPLORE_CONCURRENCY,
  type NormalizedSubagentTask,
  type SubagentResult,
} from "./types.js";

export interface BatchDependencies {
  parentPermission: PermissionManager;
  parentTools: ToolSet;
  client: OpenAI;
  model: string;
  parentSessionId: string;
  signal?: AbortSignal;
}

export interface BatchOutcome {
  results: SubagentResult[];
  warnings: string[];
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

function rangesOverlap(a: string[], b: string[]): boolean {
  for (const left of a) {
    for (const right of b) {
      const leftAbs = path.resolve(left);
      const rightAbs = path.resolve(right);
      const leftInRight = path.relative(rightAbs, leftAbs);
      const rightInLeft = path.relative(leftAbs, rightAbs);
      const overlap =
        leftInRight === "" ||
        (!leftInRight.startsWith("..") && !path.isAbsolute(leftInRight)) ||
        rightInLeft === "" ||
        (!rightInLeft.startsWith("..") && !path.isAbsolute(rightInLeft));
      if (overlap) return true;
    }
  }
  return false;
}

/**
 * 同一批任务分两阶段：
 * 1) explore 并行（只读，互不影响）；
 * 2) 所有 explore 结束后 worker 串行（避免并发写文件/抢命令）。
 */
export async function runSubagentBatch(
  tasks: NormalizedSubagentTask[],
  deps: BatchDependencies,
): Promise<BatchOutcome> {
  const results = new Array<SubagentResult>(tasks.length);
  const warnings: string[] = [];
  pruneTraces(
    path.join(
      deps.parentPermission.workspacePath,
      ".agent",
      "subagents",
      safeSegment(deps.parentSessionId),
    ),
  );
  const exploreIndices = tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => task.type === "explore")
    .map(({ index }) => index);
  const workerIndices = tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => task.type === "worker")
    .map(({ index }) => index);

  if (workerIndices.length > 1) {
    for (let i = 0; i < workerIndices.length; i++) {
      for (let j = i + 1; j < workerIndices.length; j++) {
        const left = tasks[workerIndices[i]!]!;
        const right = tasks[workerIndices[j]!]!;
        if (rangesOverlap(left.scope, right.scope)) {
          warnings.push(
            `worker ${left.id} 与 ${right.id} 的 scope 有重叠，已串行执行；仍建议拆分到不同目录。`,
          );
        }
      }
    }
  }

  await mapLimit(exploreIndices, MAX_EXPLORE_CONCURRENCY, async (index) => {
    const task = tasks[index]!;
    const result = await runSubagent({
      task,
      parentPermission: deps.parentPermission,
      parentTools: deps.parentTools,
      client: deps.client,
      model: deps.model,
      parentSessionId: deps.parentSessionId,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    results[index] = result;
  });

  for (const index of workerIndices) {
    if (deps.signal?.aborted) {
      const task = tasks[index]!;
      results[index] = {
        id: task.id,
        type: task.type,
        status: "failed",
        summary: "父任务已取消，worker 未开始。",
        findings: [],
        changedFiles: [],
        tests: [],
        openQuestions: [],
        neededContext: [],
        steps: 0,
        durationMs: 0,
        error: "父任务已取消",
      };
      continue;
    }

    results[index] = await runSubagent({
      task: tasks[index]!,
      parentPermission: deps.parentPermission,
      parentTools: deps.parentTools,
      client: deps.client,
      model: deps.model,
      parentSessionId: deps.parentSessionId,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  }

  return {
    results: results.filter((result): result is SubagentResult => Boolean(result)),
    warnings,
  };
}
