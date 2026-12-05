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
import { closePrompt, execute, getSchemas } from "./tools/index.js";

const apiKey = process.env.API_KEY;
if (!apiKey) {
  console.error("缺少 API_KEY：请在 .env 里设置 API_KEY=sk-xxx");
  process.exit(1);
}

const client = new OpenAI({
  apiKey,
  baseURL: process.env.BASE_URL ?? "https://api.deepseek.com",
});

const MODEL = process.env.MODEL ?? "deepseek-chat";
const MAX_STEPS = Number(process.env.MAX_STEPS ?? 20) || 20;

const SYSTEM = `你是一个能操作本地文件和命令行的编程助手。
但是仅限于当前目录下，不要离开本项目目录进行修改文件，
需要时调用工具，完成任务后直接用文字总结，不要再调用工具。`;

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

export async function run(task: string): Promise<void> {
  let messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: task },
  ];

  // 防止模型拿着同样的参数反复调用同一个工具，白耗步数
  const callCounts = new Map<string, number>();

  // 上下文压缩状态
  const completion = createModelCompletion(client, MODEL, SUMMARY_MAX_TOKENS);
  let lastUsage: TokenUsageInfo | undefined;
  let lastCompaction: CompactionRecord | undefined;
  let compactionFailures = 0;

  try {
    for (let step = 1; step <= MAX_STEPS; step++) {
      if (CONTEXT_ENABLED) {
        const tokens = estimateContextTokens(messages, {
          usage: lastUsage,
          extraChars: JSON.stringify(getSchemas()).length,
        });

        if (shouldCompact(tokens, CONTEXT_CONFIG)) {
          try {
            const outcome = await compactMessages(
              messages,
              { config: CONTEXT_CONFIG, completion },
              lastCompaction,
            );
            if (outcome) {
              console.log(
                `[上下文压缩] ${tokens} → ${outcome.record.tokensAfter} tokens，` +
                  `保留 ${outcome.messages.length} 条消息${outcome.record.degraded ? "（降级摘要）" : ""}`,
              );
              messages = outcome.messages;
              lastCompaction = outcome.record;
              lastUsage = undefined;
              compactionFailures = 0;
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
                messages = degraded.messages;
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

      // 手动构造 assistant 消息，保留 tool_calls
      messages.push({
        role: "assistant",
        content: msg.content,
        tool_calls: msg.tool_calls,
      });

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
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
            const args = JSON.parse(rawArgs) as Record<string, unknown>;
            result = await execute(name, args);
          }
        } catch (error: unknown) {
          result = `工具执行出错：${error instanceof Error ? error.message : String(error)}`;
        }

        console.log(`    → ${result.replace(/\s+/g, " ").slice(0, 200)}`);

        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: result,
        });
      }
    }

    console.log(`\n[达到 ${MAX_STEPS} 步上限，已停止]`);
  } finally {
    closePrompt();
  }
}

const task = process.argv.slice(2).join(" ").trim();
if (!task) {
  console.error('用法：npm run agent -- "你的任务"');
  process.exit(1);
}

run(task).catch((error) => {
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
