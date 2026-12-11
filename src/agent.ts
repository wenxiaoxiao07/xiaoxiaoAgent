import { createInterface } from "node:readline";
import { join } from "node:path";
import { runLoop, type AgentEvent } from "./agent/loop.js";
import {
  CONTEXT_CONFIG,
  CONTEXT_ENABLED,
  MAX_STEPS,
  MODEL,
  REPEAT_MAX_TIMES,
  REPEAT_WINDOW_STEPS,
  SUMMARY_MAX_TOKENS,
  SYSTEM_PROMPT,
  createClient,
} from "./agent/system.js";
import type { ChatMessage, CompactionRecord } from "./context/types.js";
import { createRuntimeToolSet } from "./mcp/adaptor.js";
import { PermissionManager } from "./permissions.js";
import { createDelegateTool } from "./subagents/delegate.js";
import { McpManager } from "./mcp/manager.js";
import {
  SessionStore,
  defaultSessionsRoot,
  listSessions,
  pendingResultContent,
  readEventsFile,
  replaySession,
  type PendingToolCall,
} from "./session/index.js";
import { closePrompt } from "./tools/index.js";

interface CliOptions {
  task: string;
  resumeId?: string;
  continueLatest: boolean;
  dryRun: boolean;
  yes: boolean;
  mcpConfig?: string;
}

function parseCli(argv: string[]): CliOptions {
  const parts: string[] = [];
  let resumeId: string | undefined;
  let continueLatest = false;
  let dryRun = false;
  let yes = false;
  let mcpConfig: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--resume") {
      const id = argv[++index];
      if (!id) throw new Error("--resume 需要一个会话 ID");
      resumeId = id;
    } else if (arg.startsWith("--resume=")) {
      resumeId = arg.slice("--resume=".length);
    } else if (arg === "--continue") {
      continueLatest = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--mcp-config") {
      const file = argv[++index];
      if (!file) throw new Error("--mcp-config 需要一个配置文件路径");
      mcpConfig = file;
    } else if (arg.startsWith("--mcp-config=")) {
      mcpConfig = arg.slice("--mcp-config=".length);
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("--")) {
      throw new Error(`未知参数：${arg}`);
    } else {
      parts.push(arg);
    }
  }

  return { task: parts.join(" ").trim(), resumeId, continueLatest, dryRun, yes, mcpConfig };
}

function printUsage(): void {
  console.log(`用法：
  npm run agent -- "你的任务"                 新建会话并执行
  npm run agent -- --continue                恢复最近的会话
  npm run agent -- --resume <会话ID>          恢复指定会话（可再跟一段任务）
  npm run agent -- --resume <会话ID> --dry-run 只查看会话状态，不调用模型
  npm run agent -- --continue --yes          非交互环境下明确确认恢复
  npm run agent -- --mcp-config <文件>       使用指定的 MCP 配置（必须在工作区外）`);
}

function lastText(messages: readonly ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (typeof message.content === "string" && message.content.trim()) {
      return message.content.replace(/\s+/g, " ").slice(0, 160);
    }
    if (Array.isArray(message.content)) {
      const text = message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join(" ")
        .trim();
      if (text) return text.replace(/\s+/g, " ").slice(0, 160);
    }
  }
  return "(无)";
}

function describeSession(sessionId: string, sessionsRoot: string): void {
  const path = join(sessionsRoot, sessionId, "events.jsonl");
  const read = readEventsFile(path);
  const state = replaySession(read.events, SYSTEM_PROMPT);
  const goalMessage = state.messages.find((message) => message.role === "user");
  const goal =
    goalMessage && typeof goalMessage.content === "string" ? goalMessage.content : "(无)";

  console.log(`[会话] ${sessionId}`);
  console.log(`  事件：${read.events.length}${read.truncated ? "（末尾有未写完的半行）" : ""}`);
  console.log(`  消息：${state.messages.length} 条`);
  console.log(`  目标：${goal.replace(/\s+/g, " ").slice(0, 200)}`);
  if (state.lastCompaction) {
    console.log(
      `  最近压缩：${state.lastCompaction.tokensBefore} → ${state.lastCompaction.tokensAfter} tokens`,
    );
  }
  if (state.pending.length > 0) {
    console.log(`  中断时未记录结果的工具调用：${state.pending.length} 条`);
    for (const item of state.pending) {
      console.log(`    - ${item.name}（${item.status === "started" ? "结果未知" : "未执行"}）`);
    }
  }
  console.log(`  最近内容：${lastText(state.messages)}`);
}

async function confirmResume(
  sessionId: string,
  messages: readonly ChatMessage[],
  pending: readonly PendingToolCall[],
): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error("[会话] 当前不是交互式终端，拒绝自动恢复；确认后可加 --yes 重新运行。");
    process.exit(1);
  }

  console.log(`[会话] ${sessionId}`);
  console.log(`  已恢复 ${messages.length} 条消息`);
  if (pending.length > 0) {
    console.log(`  有 ${pending.length} 条工具调用在中断时没有结果记录`);
    for (const item of pending) {
      console.log(`    - ${item.name}（${item.status === "started" ? "结果未知" : "未执行"}）`);
    }
  }
  console.log(`  最近内容：${lastText(messages)}`);

  const answer = await new Promise<string>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question("继续这次会话？[y/N] ", (value) => {
      rl.close();
      resolve(value);
    });
  });
  if (!/^y(es)?$/i.test(answer.trim())) {
    console.log("已取消恢复。");
    process.exit(0);
  }
}

function ensureApiKey(): ReturnType<typeof createClient> {
  try {
    return createClient();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function cliEmitter(event: AgentEvent): void {
  switch (event.type) {
    case "tool_start":
      console.log(`[第 ${event.step} 步] ${event.name}(${JSON.stringify(event.args).slice(0, 80)})`);
      break;
    case "tool_result":
      console.log(`    → ${event.result.replace(/\s+/g, " ").slice(0, 200)}`);
      break;
    case "compaction":
      console.log(
        `[上下文压缩] ${event.tokensBefore} → ${event.tokensAfter} tokens，` +
          `保留 ${event.messages} 条消息${event.degraded ? "（降级摘要）" : ""}`,
      );
      break;
    case "done":
      console.log(`\n[完成，共 ${event.steps} 步]\n${event.reply || "(模型没有返回文本)"}`);
      break;
    case "max_steps":
      console.log(`\n[达到 ${event.steps} 步上限，已停止]`);
      break;
    default:
      break;
  }
}

export async function run(cli: CliOptions): Promise<void> {
  const sessionsRoot = defaultSessionsRoot(process.cwd());

  let store: SessionStore;
  let messages: ChatMessage[];
  let messageSeqs: number[];
  let lastCompaction: CompactionRecord | undefined;
  let client: ReturnType<typeof createClient>;

  if (cli.resumeId || cli.continueLatest) {
    const sessionId = cli.resumeId ?? listSessions(sessionsRoot)[0]?.sessionId;
    if (!sessionId) {
      console.error("没有可恢复的会话。");
      process.exit(1);
    }

    if (cli.dryRun) {
      describeSession(sessionId, sessionsRoot);
      return;
    }

    client = ensureApiKey();
    const opened = SessionStore.open(sessionId, process.cwd(), sessionsRoot);
    store = opened.store;
    const state = replaySession(opened.events, SYSTEM_PROMPT);
    messages = state.messages;
    messageSeqs = state.messageSeqs;
    lastCompaction = state.lastCompaction;

    if (opened.truncated) {
      console.error("[会话] 发现未写完的最后一行，已截断到最后一个完整事件。");
    }
    console.log(`[会话] 恢复 ${sessionId}（${opened.events.length} 条事件）`);

    if (!cli.yes) {
      await confirmResume(sessionId, messages, state.pending);
    }

    // 中断时没写结果的工具调用：补一条合成结果，让模型先检查状态再决定
    for (const item of state.pending) {
      const content = pendingResultContent(item);
      const event = store.append({
        type: "tool_result",
        toolCallId: item.toolCallId,
        content,
      });
      messages.push({ role: "tool", tool_call_id: item.toolCallId, content });
      messageSeqs.push(event.seq);
      console.log(
        `[会话] 补记中断的工具调用 ${item.name}（${item.status === "started" ? "结果未知" : "未执行"}）`,
      );
    }

    if (cli.task) {
      const event = store.append({ type: "user_message", content: cli.task });
      messages.push({ role: "user", content: cli.task });
      messageSeqs.push(event.seq);
    }
  } else {
    if (cli.dryRun) {
      console.error("--dry-run 只能配合 --resume 或 --continue 使用。");
      process.exit(1);
    }
    if (!cli.task) {
      printUsage();
      process.exit(1);
    }

    client = ensureApiKey();
    store = SessionStore.create(process.cwd(), sessionsRoot, { model: MODEL });
    const userEvent = store.append({ type: "user_message", content: cli.task });
    messages = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: cli.task },
    ];
    messageSeqs = [0, userEvent.seq];
    console.log(`[会话] ${store.sessionId}（恢复：npm run agent -- --resume ${store.sessionId}）`);
  }

  const mcp = new McpManager();
  await mcp.start();
  for (const server of mcp.listServers()) {
    console.log(
      `[MCP] ${server.name}: ${server.state}${server.toolCount ? `（${server.toolCount} 个工具）` : ""}${
        server.error ? ` - ${server.error}` : ""
      }`,
    );
  }

  try {
    await mcp.refreshAll();
    const permissions = new PermissionManager();
    const tools = createRuntimeToolSet(mcp, permissions);
    tools.register(
      createDelegateTool({
        parentPermission: permissions,
        parentTools: tools,
        client,
        model: MODEL,
        parentSessionId: store.sessionId,
      }),
    );
    await runLoop({
      store,
      messages,
      messageSeqs,
      ...(lastCompaction ? { lastCompaction } : {}),
      systemPrompt: SYSTEM_PROMPT,
      client,
      model: MODEL,
      tools,
      emit: cliEmitter,
      maxSteps: MAX_STEPS,
      repeatWindowSteps: REPEAT_WINDOW_STEPS,
      repeatMaxTimes: REPEAT_MAX_TIMES,
      contextConfig: CONTEXT_CONFIG,
      contextEnabled: CONTEXT_ENABLED,
      summaryMaxTokens: SUMMARY_MAX_TOKENS,
    });
  } finally {
    closePrompt();
    store.close();
    await mcp.shutdown().catch(() => undefined);
  }
}

const cli = parseCli(process.argv.slice(2));
if (cli.mcpConfig) process.env.NAMI_MCP_CONFIG = cli.mcpConfig;
run(cli).catch((error) => {
  const status = (error as { status?: number }).status;
  if (status === 401) {
    console.error("API Key 无效（401），请检查 .env 里的 API_KEY");
  } else if (status === 402) {
    console.error("账户余额不足（402），请到平台充值后再试");
  } else {
    console.error(error);
  }
  process.exit(1);
});
