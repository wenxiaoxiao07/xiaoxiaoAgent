import { createInterface } from "node:readline";
import { join } from "node:path";
import OpenAI from "openai";
import { compactMessages, degradeMessages } from "./context/compact.js";
import { createModelCompletion } from "./context/summary.js";
import { estimateContextTokens, shouldCompact } from "./context/tokens.js";
import type {
  ChatMessage,
  CompactionRecord,
  ContextConfig,
  TokenUsageInfo,
} from "./context/types.js";
import {
  SessionStore,
  defaultSessionsRoot,
  listSessions,
  pendingResultContent,
  readEventsFile,
  replaySession,
  type PendingToolCall,
  type SessionEvent,
} from "./session/index.js";
import { buildSkillIndex, getSkillWarnings } from "./skills/index.js";
import { closePrompt, execute, getSchemas } from "./tools/index.js";

const apiKey = process.env.API_KEY;
const client = new OpenAI({
  apiKey: apiKey ?? "missing-api-key",
  baseURL: process.env.BASE_URL ?? "https://api.deepseek.com",
});

const MODEL = process.env.MODEL ?? "deepseek-chat";
const MAX_STEPS = Number(process.env.MAX_STEPS ?? 20) || 20;

const IS_WINDOWS = process.platform === "win32";
const SHELL_NAME = IS_WINDOWS ? "cmd.exe" : (process.env.SHELL ?? "/bin/sh");

const SKILL_INDEX = buildSkillIndex();
for (const warning of getSkillWarnings()) console.warn(`[技能] ${warning}`);

const SYSTEM = [
  "你是一个能操作本地文件和命令行的编程助手。",
  "但是仅限于当前目录下，不要离开本项目目录进行修改文件；需要时调用工具，完成任务后直接用文字总结，不要再调用工具。",
  "",
  "运行环境（必须遵守）：",
  `- 操作系统：${process.platform}${IS_WINDOWS ? "（Windows）" : ""}；项目根目录：${process.cwd()}`,
  `- run_shell 通过 ${SHELL_NAME} 执行命令${IS_WINDOWS ? "，不是 bash，也不是 PowerShell" : ""}。`,
  IS_WINDOWS
    ? "- Windows 命令写法：列目录 dir；查找文件 dir /s /b 文件名；搜索文本 findstr；不要使用 ls、cat、find、grep、rm、cp、mv、sed、awk、head、tail、2>/dev/null 等 Unix 命令或语法。"
    : "- 命令写法遵循当前系统 shell。",
  "- 读取文件内容优先用 read_file（只读、不需要确认），不要用 cat/type 读文件；写文件用 write_file。",
  "- run_shell 只用于构建、测试、运行程序、git 等必须执行命令的场景。",
  "- 工具失败时不要凭空猜测项目内容：换正确工具或当前平台的写法重试，或说明失败原因。",
  ...(SKILL_INDEX ? ["", SKILL_INDEX] : []),
].join("\n");

/** 上下文压缩配置：窗口 - 预留 = 触发线；keepRecent 是压缩后至少保留的 token。 */
const CONTEXT_CONFIG: ContextConfig = {
  contextWindow: Number(process.env.NAMI_CONTEXT_WINDOW ?? 128000) || 128000,
  reserveTokens: Number(process.env.NAMI_CONTEXT_RESERVE ?? 16384) || 16384,
  keepRecentTokens: Number(process.env.NAMI_CONTEXT_KEEP ?? 20000) || 20000,
};

const CONTEXT_ENABLED = process.env.NAMI_CONTEXT_DISABLE !== "1";
const SUMMARY_MAX_TOKENS = Math.min(
  Math.max(1024, Math.floor(CONTEXT_CONFIG.reserveTokens * 0.8)),
  8000,
);

interface CliOptions {
  task: string;
  resumeId?: string;
  continueLatest: boolean;
  dryRun: boolean;
  yes: boolean;
}

function parseCli(argv: string[]): CliOptions {
  const parts: string[] = [];
  let resumeId: string | undefined;
  let continueLatest = false;
  let dryRun = false;
  let yes = false;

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
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("--")) {
      throw new Error(`未知参数：${arg}`);
    } else {
      parts.push(arg);
    }
  }

  return { task: parts.join(" ").trim(), resumeId, continueLatest, dryRun, yes };
}

function printUsage(): void {
  console.log(`用法：
  npm run agent -- "你的任务"                 新建会话并执行
  npm run agent -- --continue                恢复最近的会话
  npm run agent -- --resume <会话ID>          恢复指定会话（可再跟一段任务）
  npm run agent -- --resume <会话ID> --dry-run 只查看会话状态，不调用模型
  npm run agent -- --continue --yes          非交互环境下明确确认恢复`);
}

/** 带简单重试的请求：429 / 5xx 时重试 2 次 */
async function chat(messages: ChatMessage[]): Promise<OpenAI.ChatCompletion> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.chat.completions.create({ model: MODEL, messages, tools: getSchemas() });
    } catch (error) {
      const status = (error as { status?: number }).status;
      const retryable = status === 429 || (typeof status === "number" && status >= 500);
      if (retryable && attempt < 3) {
        console.error(`[请求失败（${status}），第 ${attempt} 次重试...]`);
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        continue;
      }
      throw error;
    }
  }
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
  const state = replaySession(read.events, SYSTEM);
  const goalMessage = state.messages.find((message) => message.role === "user");
  const goal =
    goalMessage && typeof goalMessage.content === "string" ? goalMessage.content : "(无)";

  console.log(`[会话] ${sessionId}`);
  console.log(`  事件：${read.events.length}${read.truncated ? "（末尾有未写完的半行）" : ""}`);
  console.log(`  消息：${state.messages.length} 条`);
  console.log(`  目标：${goal.replace(/\s+/g, " ").slice(0, 200)}`);
  if (state.lastCompaction) {
    console.log(`  最近压缩：${state.lastCompaction.tokensBefore} → ${state.lastCompaction.tokensAfter} tokens`);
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
    console.error(
      "[会话] 当前不是交互式终端，拒绝自动恢复；确认后可加 --yes 重新运行。",
    );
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

function ensureApiKey(): void {
  if (!apiKey) {
    console.error("缺少 API_KEY：请在 .env 里设置 API_KEY=sk-xxx");
    process.exit(1);
  }
}

export async function run(cli: CliOptions): Promise<void> {
  const sessionsRoot = defaultSessionsRoot(process.cwd());

  let store: SessionStore;
  let messages: ChatMessage[];
  let messageSeqs: number[];
  let lastCompaction: CompactionRecord | undefined;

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

    ensureApiKey();
    const opened = SessionStore.open(sessionId, process.cwd(), sessionsRoot);
    store = opened.store;
    const state = replaySession(opened.events, SYSTEM);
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

    ensureApiKey();
    store = SessionStore.create(process.cwd(), sessionsRoot, { model: MODEL });
    const userEvent = store.append({ type: "user_message", content: cli.task });
    messages = [
      { role: "system", content: SYSTEM },
      { role: "user", content: cli.task },
    ];
    messageSeqs = [0, userEvent.seq];
    console.log(`[会话] ${store.sessionId}（恢复：npm run agent -- --resume ${store.sessionId}）`);
  }

  // 防止模型拿着同样的参数反复调用同一个工具，白耗步数
  const callCounts = new Map<string, number>();

  // 上下文压缩状态
  const completion = createModelCompletion(client, MODEL, SUMMARY_MAX_TOKENS);
  let lastUsage: TokenUsageInfo | undefined;
  let compactionFailures = 0;

  try {
    for (let step = 1; step <= MAX_STEPS; step++) {
      if (CONTEXT_ENABLED) {
        const tokens = estimateContextTokens(messages, {
          usage: lastUsage,
          extraChars: JSON.stringify(getSchemas()).length,
        });

        if (shouldCompact(tokens, { ...CONTEXT_CONFIG })) {
          try {
            const outcome = await compactMessages(
              messages,
              { config: CONTEXT_CONFIG, completion },
              lastCompaction,
            );
            if (outcome) {
              const cut = outcome.record.firstKeptIndex;
              const replacedThroughSeq = messageSeqs[cut - 1] ?? 0;
              const event = store.append({
                type: "compaction",
                replacedThroughSeq,
                summaryText: outcome.record.summaryText,
                doc: outcome.record.doc,
                tokensBefore: outcome.record.tokensBefore,
                tokensAfter: outcome.record.tokensAfter,
                degraded: outcome.record.degraded,
                ...(outcome.record.degradedReason
                  ? { degradedReason: outcome.record.degradedReason }
                  : {}),
              });

              messages = outcome.messages;
              messageSeqs = [0, event.seq, ...messageSeqs.slice(cut)];
              lastCompaction = outcome.record;
              lastUsage = undefined;
              compactionFailures = 0;
              console.log(
                `[上下文压缩] ${outcome.record.tokensBefore} → ${outcome.record.tokensAfter} tokens，` +
                  `保留 ${outcome.messages.length} 条消息${outcome.record.degraded ? "（降级摘要）" : ""}`,
              );
            }
          } catch (error: unknown) {
            compactionFailures += 1;
            const reason = error instanceof Error ? error.message : String(error);
            console.error(`[上下文压缩失败 ${compactionFailures}/2] ${reason}`);
            if (compactionFailures >= 2) {
              const degraded = degradeMessages(
                messages,
                { config: CONTEXT_CONFIG, completion },
                `连续 ${compactionFailures} 次压缩失败：${reason}`,
              );
              if (degraded) {
                const cut = degraded.record.firstKeptIndex;
                const replacedThroughSeq = messageSeqs[cut - 1] ?? 0;
                const event = store.append({
                  type: "compaction",
                  replacedThroughSeq,
                  summaryText: degraded.record.summaryText,
                  doc: degraded.record.doc,
                  tokensBefore: degraded.record.tokensBefore,
                  tokensAfter: degraded.record.tokensAfter,
                  degraded: true,
                  degradedReason: degraded.record.degradedReason ?? reason,
                });
                messages = degraded.messages;
                messageSeqs = [0, event.seq, ...messageSeqs.slice(cut)];
                lastCompaction = degraded.record;
                lastUsage = undefined;
                compactionFailures = 0;
                console.log(
                  `[上下文降级] 已丢弃最旧消息（保留 ${degraded.messages.length} 条，${degraded.record.tokensAfter} tokens）`,
                );
              }
            }
          }
        }
      }

      const requestLength = messages.length;
      const resp = await chat(messages);
      lastUsage = resp.usage?.prompt_tokens
        ? { promptTokens: resp.usage.prompt_tokens, messageCount: requestLength }
        : undefined;

      const msg = resp.choices[0].message;

      store.append({
        type: "assistant_message",
        content: msg.content ?? null,
        toolCalls: (msg.tool_calls ?? []).map((call) => ({
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        })),
      });

      // 手动构造 assistant 消息，保留 tool_calls
      messages.push({
        role: "assistant",
        content: msg.content,
        tool_calls: msg.tool_calls,
      });
      messageSeqs.push(store.lastSeq);

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        store.append({ type: "run_end", reason: "completed" });
        console.log(`\n[完成，共 ${step} 步]\n${msg.content ?? "(模型没有返回文本)"}`);
        return;
      }

      for (const call of msg.tool_calls) {
        const name = call.function.name;
        const rawArgs = call.function.arguments;
        console.log(`[第 ${step} 步] ${name}(${rawArgs.slice(0, 80)})`);

        let result: string;
        try {
          const signature = `${name}:${rawArgs}`;
          const times = (callCounts.get(signature) ?? 0) + 1;
          callCounts.set(signature, times);

          if (times > 2) {
            result = "重复调用：同样的工具和参数已经执行过了，请换一种方式，或者直接总结结果。";
          } else {
            store.append({ type: "tool_started", toolCallId: call.id, name });
            const args = JSON.parse(rawArgs) as Record<string, unknown>;
            result = await execute(name, args);
          }
        } catch (error: unknown) {
          result = `工具执行出错：${error instanceof Error ? error.message : String(error)}`;
        }

        const resultEvent = store.append({
          type: "tool_result",
          toolCallId: call.id,
          content: result,
        });
        console.log(`    → ${result.replace(/\s+/g, " ").slice(0, 200)}`);

        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: result,
        });
        messageSeqs.push(resultEvent.seq);
      }
    }

    store.append({ type: "run_end", reason: "max_steps" });
    console.log(`\n[达到 ${MAX_STEPS} 步上限，已停止]`);
  } catch (error: unknown) {
    store.append({
      type: "run_end",
      reason: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    closePrompt();
    store.close();
  }
}

const cli = parseCli(process.argv.slice(2));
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
