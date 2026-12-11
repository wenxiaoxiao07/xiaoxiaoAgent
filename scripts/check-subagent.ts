import { mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLoop } from "../src/agent/loop.js";
import {
  CONTEXT_CONFIG,
  CONTEXT_ENABLED,
  SUMMARY_MAX_TOKENS,
} from "../src/agent/system.js";
import { PermissionManager } from "../src/permissions.js";
import { ToolSet } from "../src/registry.js";
import { DelegateBudget } from "../src/subagents/budget.js";
import { MemorySessionStore } from "../src/subagents/memory-store.js";
import { parseSubagentReply } from "../src/subagents/output.js";
import { buildWorkerPrompt, normalizeScope } from "../src/subagents/prompt.js";
import { pruneTraces } from "../src/subagents/runtime.js";
import {
  isSubagentShellEnabled,
  isSubagentToolAllowed,
  type NormalizedSubagentTask,
  type SubagentResult,
} from "../src/subagents/types.js";
import { isToolResultExecuted, isToolResultSuccess } from "../src/tools/result.js";

const workspace = process.cwd();
const checks: Array<[string, boolean]> = [];

function check(name: string, condition: boolean): void {
  checks.push([name, condition]);
  console.log(`  ${condition ? "ok  " : "FAIL"} ${name}`);
}

async function main(): Promise<void> {
  console.log("子智能体核心边界检查\n");

  const fenced = parseSubagentReply(
    '```json\n{"status":"ok","summary":"done","findings":["a.ts:1"],"changedFiles":[],"tests":[],"openQuestions":[],"neededContext":[]}\n```',
  );
  check("解析带换行的 ```json 围栏", fenced.status === "completed" && fenced.summary === "done");

  const fallback = parseSubagentReply("没有 JSON 的自由文本");
  check("非 JSON 输出降级为 partial 并保留原文", fallback.status === "partial" && fallback.parseFallback);

  const need = parseSubagentReply('{"status":"need_context","summary":"缺少配置","neededContext":["API key"]}');
  check("need_context 状态与补充信息", need.status === "needs_context" && need.neededContext[0] === "API key");
  check("未知状态按 partial", parseSubagentReply('{"status":"weird","summary":"x"}').status === "partial");

  const escaped = normalizeScope(workspace, ["src/../.."]);
  check("scope 拒绝越出项目根目录", escaped.ok === false);
  const scoped = normalizeScope(workspace, ["src", "web/src"]);
  check("scope 接受项目内相对路径", scoped.ok === true && scoped.roots.length === 2);

  const parent = new PermissionManager({
    ask: async () => ({ answer: "y" }),
    workspace,
  });
  const child = parent.child({ allowedRoots: [path.join(workspace, "src")] });
  const readOutside = await child.check("read_file", { path: "package.json" }, "safe");
  check("子权限拒绝 scope 外的读", !readOutside.allowed);
  const listRoot = await child.check("list_dir", {}, "safe");
  check("子权限不会因 list_dir 缺省 path 而放行根目录", !listRoot.allowed);
  const readInside = await child.check("read_file", { path: "src/agent.ts" }, "safe");
  check("子权限允许 scope 内的读", readInside.allowed);
  const trace = await child.check("read_file", { path: ".agent/sessions/x/events.jsonl" }, "safe");
  check("子权限拒绝读取 .agent trace", !trace.allowed);

  check("默认不给子智能体 shell", !isSubagentShellEnabled({}));
  check("显式 NAMI_SUBAGENT_SHELL=1 才启用 shell", isSubagentShellEnabled({ NAMI_SUBAGENT_SHELL: "1" }));
  check("worker 默认工具准入排除 run_shell", !isSubagentToolAllowed("worker", "run_shell", false));
  check("worker 显式开启后才准入 run_shell", isSubagentToolAllowed("worker", "run_shell", true));
  check("worker 默认仍可写文件", isSubagentToolAllowed("worker", "write_file", false));
  check("explore 即使开启 shell 也不准入 run_shell", !isSubagentToolAllowed("explore", "run_shell", true));

  const workerPrompt = buildWorkerPrompt({
    workspace,
    goal: "改一个文件",
    scope: ["src"],
    acceptance: "通过检查",
  });
  check(
    "worker 默认 prompt 不提供 run_shell",
    !workerPrompt.includes("可使用 read_file / list_dir / write_file / run_shell") &&
      workerPrompt.includes("没有 run_shell"),
  );
  const shellPrompt = buildWorkerPrompt({
    workspace,
    goal: "改一个文件",
    scope: ["src"],
    acceptance: "通过检查",
    allowShell: true,
  });
  check("显式启用后 prompt 才包含 run_shell", shellPrompt.includes("run_shell"));

  check(
    "isToolResultSuccess 识别成功写入",
    isToolResultSuccess("已写入 a.ts（3 字符）") === true,
  );
  check(
    "isToolResultSuccess 识别失败写入",
    isToolResultSuccess("写入失败：磁盘只读") === false,
  );
  check(
    "isToolResultSuccess 识别读取失败",
    isToolResultSuccess("读取失败：ENOENT") === false,
  );
  check(
    "isToolResultSuccess 不把未执行当成进展",
    isToolResultSuccess("未执行：本次运行已派发 8/8 个子任务。") === false,
  );
  check("isToolResultExecuted 不把用户拒绝算执行", !isToolResultExecuted("用户拒绝：不要改这个文件"));
  check("isToolResultExecuted 不把预算拒绝算执行", !isToolResultExecuted("未执行：本次运行已派发 8/8 个子任务。"));

  const budgetTask = (id: string, maxSteps = 5): NormalizedSubagentTask => ({
    id,
    type: "explore",
    goal: `任务 ${id}`,
    context: "",
    scope: [],
    acceptance: "",
    maxSteps,
  });
  const budgetResult = (steps: number): SubagentResult => ({
    id: "r",
    type: "explore",
    status: "completed",
    summary: "done",
    findings: [],
    changedFiles: [],
    tests: [],
    openQuestions: [],
    neededContext: [],
    steps,
    durationMs: 1000,
  });

  const budget = new DelegateBudget({ maxTasks: 2, maxSteps: 20, maxDurationMs: 60_000 });
  check("DelegateBudget 默认范围内放行", budget.check([budgetTask("a"), budgetTask("b")]) === null);
  const overTasks = new DelegateBudget({ maxTasks: 1, maxSteps: 20, maxDurationMs: 60_000 });
  check(
    "DelegateBudget 超过任务数返回未执行文案",
    overTasks.check([budgetTask("a"), budgetTask("b")])?.startsWith("未执行：") === true,
  );
  const overSteps = new DelegateBudget({ maxTasks: 8, maxSteps: 5, maxDurationMs: 60_000 });
  check(
    "DelegateBudget 超过步数返回未执行文案",
    overSteps.check([budgetTask("a", 5), budgetTask("b", 5)])?.startsWith("未执行：") === true,
  );
  budget.consume([budgetResult(3), budgetResult(2)]);
  check("DelegateBudget consume 后拒绝继续派发", budget.check([budgetTask("c")])?.startsWith("未执行：") === true);
  check(
    "DelegateBudget usage 记录实际消耗",
    budget.usage.tasks === 2 && budget.usage.steps === 5 && budget.usage.durationMs === 2000,
  );

  const traceDir = mkdtempSync(path.join(os.tmpdir(), "nami-subagent-traces-"));
  const oldTrace = path.join(traceDir, "old.jsonl");
  const newTrace = path.join(traceDir, "new.jsonl");
  writeFileSync(oldTrace, "{}\n", "utf-8");
  writeFileSync(newTrace, "{}\n", "utf-8");
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000);
  utimesSync(oldTrace, eightDaysAgo, eightDaysAgo);
  pruneTraces(traceDir);
  check("pruneTraces 删除 7 天前的 trace", !existsSync(oldTrace));
  check("pruneTraces 保留新 trace", existsSync(newTrace));
  rmSync(traceDir, { recursive: true, force: true });

  let finalRequest: { tools?: unknown; messages: Array<{ role: string; content?: string }> } | undefined;
  const finalClient = {
    chat: {
      completions: {
        create: async (request: {
          tools?: unknown;
          messages: Array<{ role: string; content?: string }>;
        }) => {
          finalRequest = request;
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  content:
                    '{"status":"ok","summary":"done","findings":[],"changedFiles":[],"tests":[],"openQuestions":[],"neededContext":[]}',
                },
              },
            ],
            usage: { prompt_tokens: 1 },
          };
        },
      },
    },
  };
  const finalStore = new MemorySessionStore("final-turn-check");
  const finalUser = finalStore.append({ type: "user_message", content: "测试收尾回合" });
  const finalResult = await runLoop({
    store: finalStore,
    messages: [
      { role: "system", content: "system" },
      { role: "user", content: "测试收尾回合" },
    ],
    messageSeqs: [0, finalUser.seq],
    systemPrompt: "system",
    client: finalClient as never,
    model: "fake",
    tools: new ToolSet(new PermissionManager({ ask: async () => ({ answer: "y" }), workspace })),
    emit: () => {},
    maxSteps: 1,
    forceFinalAnswerOnLastStep: true,
    contextConfig: CONTEXT_CONFIG,
    contextEnabled: CONTEXT_ENABLED,
    summaryMaxTokens: SUMMARY_MAX_TOKENS,
  });
  check("最后一步请求省略 tools", finalRequest?.tools === undefined);
  check(
    "最后一步临时提示不写入历史",
    finalRequest?.messages.at(-1)?.content?.includes("最后一步") === true &&
      finalStore.events.filter((event) => event.type === "user_message").length === 1,
  );
  check("最后一步仍能返回结构化结果", finalResult.steps === 1);
  finalStore.close();

  const failed = checks.filter(([, ok]) => !ok);
  console.log(`\n${failed.length === 0 ? "全部通过" : "存在失败"}：${checks.length - failed.length}/${checks.length}`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
