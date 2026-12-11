import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type OpenAI from "openai";
import { runLoop } from "../agent/loop.js";
import {
  CONTEXT_CONFIG,
  CONTEXT_ENABLED,
  REPEAT_MAX_TIMES,
  REPEAT_WINDOW_STEPS,
  SUMMARY_MAX_TOKENS,
} from "../agent/system.js";
import type { PermissionManager } from "../permissions.js";
import { ToolSet } from "../registry.js";
import type { SessionEvent } from "../session/types.js";
import { isToolResultSuccess } from "../tools/result.js";
import { MemorySessionStore } from "./memory-store.js";
import { parseSubagentReply } from "./output.js";
import { buildExplorePrompt, buildWorkerPrompt, normalizeScope } from "./prompt.js";
import {
  isSubagentShellEnabled,
  isSubagentToolAllowed,
  type NormalizedSubagentTask,
  type SubagentResult,
} from "./types.js";

export interface SubagentRuntimeOptions {
  task: NormalizedSubagentTask;
  parentPermission: PermissionManager;
  parentTools: ToolSet;
  client: OpenAI;
  model: string;
  parentSessionId: string;
  signal?: AbortSignal;
  traceRoot?: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

function timeoutFor(type: NormalizedSubagentTask["type"]): number {
  const raw = Number(process.env.NAMI_SUBAGENT_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const value = Number.isFinite(raw) && raw >= 10_000 ? raw : DEFAULT_TIMEOUT_MS;
  return type === "worker" ? value * 2 : value;
}

/** 路径清洗：trace 文件名与按父会话清理目录共用。 */
export function safeSegment(value: string, fallback = "adhoc"): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, "_");
  return safe || fallback;
}

function traceFileName(workspace: string, parentSessionId: string, taskId: string): string {
  const safeParent = safeSegment(parentSessionId);
  const safeTask = safeSegment(taskId, "task");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(workspace, ".agent", "subagents", safeParent, `${safeTask}-${stamp}.jsonl`);
}

/**
 * 增量 trace：每批事件 append 一次，进程被 kill 时最多丢最后一批。
 * 不抛异常；trace 失败不应该影响子任务结果。
 */
function createTraceFlusher(file: string, events: SessionEvent[]): () => void {
  let written = 0;
  let dirReady = false;
  return () => {
    if (!dirReady) {
      mkdirSync(path.dirname(file), { recursive: true });
      dirReady = true;
    }
    const pending = events.slice(written);
    if (pending.length === 0) return;
    appendFileSync(file, pending.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf-8");
    written = events.length;
  };
}

/** 只清理当前父会话目录下超过 retentionDays 的 trace；失败静默。 */
export function pruneTraces(dir: string, retentionDays = 7): void {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60_000;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch {
        // 单个文件删除失败不影响其它文件。
      }
    }
  } catch {
    // 目录不存在或不可读时静默。
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ""))].slice(0, 50);
}

/**
 * 跑一个子智能体。它只拿到 system + task，使用独立权限管理器和独立内存会话；
 * 不经过 RunManager，避免父运行占着全局串行队列时死锁。
 */
export async function runSubagent(options: SubagentRuntimeOptions): Promise<SubagentResult> {
  const { task, parentPermission, parentTools, client, model, parentSessionId } = options;
  const startedAt = Date.now();
  const workspace = parentPermission.workspacePath;

  const scope = normalizeScope(workspace, task.scope);
  if (!scope.ok) {
    return failedResult(task, startedAt, `scope 不合法：${scope.error}`);
  }
  if (task.type === "worker" && scope.roots.length === 0) {
    return failedResult(task, startedAt, "worker 必须提供至少一个 scope");
  }

  const childPermission = parentPermission.child({
    ...(scope.roots.length > 0 ? { allowedRoots: scope.roots } : {}),
    // 子智能体只能看到工作区，不能读取父会话/技能/子任务 trace。
    deniedPaths: [path.join(workspace, ".agent")],
  });
  const childTools = new ToolSet(childPermission, {
    id: task.id,
    role: task.type,
    goal: task.goal,
  });

  // run_shell 没有 OS 级路径沙箱；默认不交给子智能体，显式设置
  // NAMI_SUBAGENT_SHELL=1 才启用（仍需用户逐条确认）。
  const allowShell = isSubagentShellEnabled();
  for (const name of parentTools.listTools()) {
    const def = parentTools.get(name);
    if (!def || def.mainOnly || !isSubagentToolAllowed(task.type, name, allowShell)) continue;
    try {
      childTools.register(def);
    } catch {
      // 父工具集里可能有同名冲突；子集跳过，不阻断整个任务。
    }
  }

  const required = task.type === "explore" ? "read_file" : "write_file";
  if (!childTools.hasTool(required)) {
    return failedResult(task, startedAt, `子智能体缺少必需工具 ${required}`);
  }

  const systemPrompt =
    task.type === "explore"
      ? buildExplorePrompt({
          workspace,
          goal: task.goal,
          ...(task.context ? { context: task.context } : {}),
          ...(task.scope.length > 0 ? { scope: task.scope } : {}),
        })
      : buildWorkerPrompt({
          workspace,
          goal: task.goal,
          ...(task.context ? { context: task.context } : {}),
          scope: task.scope,
          acceptance: task.acceptance,
          allowShell,
        });

  const store = new MemorySessionStore(task.id);
  store.append({ type: "session_start", model, workspace });
  const userEvent = store.append({ type: "user_message", content: task.goal });
  const messages = [
    { role: "system" as const, content: systemPrompt },
    { role: "user" as const, content: task.goal },
  ];
  const messageSeqs = [0, userEvent.seq];

  const controller = new AbortController();
  if (options.signal?.aborted) controller.abort();
  const forwardAbort = () => controller.abort();
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  const timeoutMs = timeoutFor(task.type);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  const traceFile = traceFileName(workspace, parentSessionId, task.id);
  const flushTrace = createTraceFlusher(traceFile, store.events);
  const changedFiles: string[] = [];
  const pendingWrites = new Map<string, string>();
  let steps = 0;
  let hitMaxSteps = false;

  try {
    const result = await runLoop({
      store,
      messages,
      messageSeqs,
      systemPrompt,
      client,
      model,
      tools: childTools,
      emit: (event) => {
        if (event.type === "step") steps = event.step;
        if (event.type === "max_steps") hitMaxSteps = true;
        if (event.type === "tool_start" && event.name === "write_file") {
          const value = event.args.path;
          if (typeof value === "string") pendingWrites.set(event.toolCallId, value);
        }
        if (event.type === "tool_result") {
          const target = pendingWrites.get(event.toolCallId);
          pendingWrites.delete(event.toolCallId);
          if (target && isToolResultSuccess(event.result)) changedFiles.push(target);
        }
        try {
          flushTrace();
        } catch {
          // trace 失败不影响子任务。
        }
      },
      signal: controller.signal,
      maxSteps: task.maxSteps,
      forceFinalAnswerOnLastStep: true,
      repeatWindowSteps: REPEAT_WINDOW_STEPS,
      repeatMaxTimes: REPEAT_MAX_TIMES,
      contextConfig: CONTEXT_CONFIG,
      contextEnabled: CONTEXT_ENABLED,
      summaryMaxTokens: SUMMARY_MAX_TOKENS,
    });

    const parsed = parseSubagentReply(result.reply);
    const status = parsed.status === "completed" && hitMaxSteps ? "partial" : parsed.status;

    let tracePath: string | undefined;
    try {
      flushTrace();
      tracePath = path.relative(workspace, traceFile) || traceFile;
    } catch {
      tracePath = undefined;
    }

    return {
      id: task.id,
      type: task.type,
      status,
      summary: parsed.summary,
      findings: unique(parsed.findings),
      changedFiles: unique(changedFiles),
      ...(parsed.changedFiles.length > 0
        ? { reportedChangedFiles: unique(parsed.changedFiles) }
        : {}),
      tests: unique(parsed.tests),
      openQuestions: unique(parsed.openQuestions),
      neededContext: unique(parsed.neededContext),
      steps: result.steps,
      durationMs: Date.now() - startedAt,
      ...(tracePath ? { tracePath } : {}),
      ...(status === "partial" && hitMaxSteps
        ? { error: `达到子任务步数上限（${task.maxSteps}），结果可能不完整` }
        : {}),
    };
  } catch (error: unknown) {
    const reason = timedOut
      ? `子任务执行超时（${timeoutMs}ms）`
      : controller.signal.aborted
        ? "子任务已取消"
        : error instanceof Error
          ? error.message
          : String(error);

    let tracePath: string | undefined;
    try {
      flushTrace();
      tracePath = path.relative(workspace, traceFile) || traceFile;
    } catch {
      tracePath = undefined;
    }

    return {
      id: task.id,
      type: task.type,
      status: timedOut || controller.signal.aborted ? "partial" : "failed",
      summary: `子任务未完成：${reason}`,
      findings: [],
      changedFiles: unique(changedFiles),
      tests: [],
      openQuestions: [],
      neededContext: [],
      steps,
      durationMs: Date.now() - startedAt,
      ...(tracePath ? { tracePath } : {}),
      error: reason,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
    store.close();
  }
}

function failedResult(
  task: NormalizedSubagentTask,
  startedAt: number,
  error: string,
): SubagentResult {
  return {
    id: task.id,
    type: task.type,
    status: "failed",
    summary: `子任务未开始：${error}`,
    findings: [],
    changedFiles: [],
    tests: [],
    openQuestions: [],
    neededContext: [],
    steps: 0,
    durationMs: Date.now() - startedAt,
    error,
  };
}
