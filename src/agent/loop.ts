import type OpenAI from "openai";
import { compactMessages, degradeMessages } from "../context/compact.js";
import { createModelCompletion } from "../context/summary.js";
import { estimateContextTokens, shouldCompact } from "../context/tokens.js";
import type {
  ChatMessage,
  CompactionRecord,
  ContextConfig,
  TokenUsageInfo,
} from "../context/types.js";
import { permission, type Ask } from "../permissions.js";
import type { ToolSet } from "../registry.js";
import type { SessionStore } from "../session/store.js";
import {
  DEFAULT_REPEAT_MAX_TIMES,
  DEFAULT_REPEAT_WINDOW_STEPS,
  RepeatGuard,
  callSignature,
  formatRepeatBlocked,
  resultDigest,
} from "./repeat.js";

/** 运行过程中向外抛的事件：CLI 打印，Web 通过 WebSocket 推送。 */
export interface AgentToolCallRef {
  id: string;
  name: string;
  source?: "builtin" | "mcp";
  server?: string;
  tool?: string;
}

export type AgentEvent =
  | { type: "step"; step: number }
  | { type: "assistant"; content: string | null; toolCalls: AgentToolCallRef[] }
  | { type: "tool_start"; step: number; toolCallId: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; step: number; toolCallId: string; name: string; result: string }
  | { type: "compaction"; tokensBefore: number; tokensAfter: number; degraded: boolean; messages: number }
  | { type: "done"; reply: string; steps: number }
  | { type: "max_steps"; steps: number };

export interface RunLoopOptions {
  store: SessionStore;
  messages: ChatMessage[];
  messageSeqs: number[];
  lastCompaction?: CompactionRecord;
  systemPrompt: string;
  client: OpenAI;
  model: string;
  /** 本轮可用的工具集：内置工具 + MCP 工具。 */
  tools: ToolSet;
  /** 注入人工确认；不传则使用终端确认（CLI）。 */
  ask?: Ask;
  emit: (event: AgentEvent) => void;
  signal?: AbortSignal;
  maxSteps: number;
  /** 重复调用检测的回溯窗口步数，默认 13；<= 0 关闭检测。 */
  repeatWindowSteps?: number;
  /** 同一签名连续得到相同结果的次数阈值，默认 3。 */
  repeatMaxTimes?: number;
  contextConfig: ContextConfig;
  contextEnabled: boolean;
  summaryMaxTokens: number;
}

function abortedError(): Error {
  const error = new Error("用户取消了本次运行");
  error.name = "AbortError";
  return error;
}

/**
 * 判断这次工具调用是否真的开始执行了。
 * 权限拒绝、参数错误、未知工具等没有产生副作用，不应占用重复调用窗口。
 */
function wasExecuted(result: string): boolean {
  return !(
    result.startsWith("未知工具") ||
    result.startsWith("参数错误") ||
    result.startsWith("用户拒绝") ||
    result.startsWith("拒绝访问") ||
    result.startsWith("未执行") ||
    result.startsWith("未知技能") ||
    result.includes("禁止访问") ||
    result.includes("被策略禁用")
  );
}

/** 只有成功结果才代表任务有进展；失败命令重试仍应被重复检测覆盖。 */
function isSuccessfulResult(result: string): boolean {
  return !(
    result.startsWith("工具执行出错") ||
    result.startsWith("命令执行出错") ||
    result.startsWith("命令超时") ||
    result.startsWith("读取失败") ||
    result.startsWith("写入失败") ||
    result.startsWith("未知技能") ||
    result.startsWith("参数错误") ||
    result.startsWith("用户拒绝") ||
    result.startsWith("拒绝访问") ||
    result.startsWith("未执行") ||
    result.startsWith("[MCP 工具返回错误]")
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortedError();
}

/** 带简单重试的请求：429 / 5xx 时重试 2 次 */
async function request(
  client: OpenAI,
  model: string,
  messages: ChatMessage[],
  tools: OpenAI.ChatCompletionTool[],
): Promise<OpenAI.ChatCompletion> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.chat.completions.create({ model, messages, tools });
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

/**
 * 核心循环：CLI 与 Web 共用。
 * 只负责「跑一轮对话」；会话的创建/恢复、锁的获取与释放由调用方处理。
 */
export async function runLoop(options: RunLoopOptions): Promise<{ reply: string; steps: number }> {
  const {
    store,
    messages,
    messageSeqs,
    systemPrompt,
    client,
    model,
    tools,
    emit,
    signal,
    maxSteps,
    contextConfig,
    contextEnabled,
    summaryMaxTokens,
  } = options;

  void systemPrompt;
  let lastCompaction = options.lastCompaction;
  // 只回溯最近若干步，避免长任务里间隔性的同参调用被误判成死循环。
  const repeatGuard = new RepeatGuard({
    windowSteps: options.repeatWindowSteps ?? DEFAULT_REPEAT_WINDOW_STEPS,
    maxTimes: options.repeatMaxTimes ?? DEFAULT_REPEAT_MAX_TIMES,
  });

  const summarize = createModelCompletion(client, model, summaryMaxTokens);
  const schemas = tools.getSchemas();

  let lastUsage: TokenUsageInfo | undefined;
  let compactionFailures = 0;
  let lastReply = "";

  permission.setAsk(options.ask);
  try {
    for (let step = 1; step <= maxSteps; step++) {
      throwIfAborted(signal);
      emit({ type: "step", step });

      if (contextEnabled) {
        const tokens = estimateContextTokens(messages, {
          usage: lastUsage,
          extraChars: JSON.stringify(schemas).length,
        });

        if (shouldCompact(tokens, contextConfig)) {
          try {
            const outcome = await compactMessages(
              messages,
              { config: contextConfig, completion: summarize },
              lastCompaction,
            );
            if (outcome) {
              const cut = outcome.record.firstKeptIndex;
              const replacedThroughSeq = messageSeqs[cut - 1] ?? 0;
              const tailSeqs = messageSeqs.slice(cut);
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

              messages.length = 0;
              messages.push(...outcome.messages);
              messageSeqs.length = 0;
              messageSeqs.push(0, event.seq, ...tailSeqs);
              lastCompaction = outcome.record;
              lastUsage = undefined;
              compactionFailures = 0;
              emit({
                type: "compaction",
                tokensBefore: outcome.record.tokensBefore,
                tokensAfter: outcome.record.tokensAfter,
                degraded: outcome.record.degraded,
                messages: messages.length,
              });
            }
          } catch (error: unknown) {
            compactionFailures += 1;
            const reason = error instanceof Error ? error.message : String(error);
            console.error(`[上下文压缩失败 ${compactionFailures}/2] ${reason}`);
            if (compactionFailures >= 2) {
              const degraded = degradeMessages(
                messages,
                { config: contextConfig, completion: summarize },
                `连续 ${compactionFailures} 次压缩失败：${reason}`,
              );
              if (degraded) {
                const cut = degraded.record.firstKeptIndex;
                const replacedThroughSeq = messageSeqs[cut - 1] ?? 0;
                const tailSeqs = messageSeqs.slice(cut);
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
                messages.length = 0;
                messages.push(...degraded.messages);
                messageSeqs.length = 0;
                messageSeqs.push(0, event.seq, ...tailSeqs);
                lastCompaction = degraded.record;
                lastUsage = undefined;
                compactionFailures = 0;
                emit({
                  type: "compaction",
                  tokensBefore: degraded.record.tokensBefore,
                  tokensAfter: degraded.record.tokensAfter,
                  degraded: true,
                  messages: messages.length,
                });
              }
            }
          }
        }
      }

      throwIfAborted(signal);
      const requestLength = messages.length;
      const resp = await request(client, model, messages, schemas);
      lastUsage = resp.usage?.prompt_tokens
        ? { promptTokens: resp.usage.prompt_tokens, messageCount: requestLength }
        : undefined;

      const msg = resp.choices[0].message;
      const storedCalls = (msg.tool_calls ?? []).map((call) => {
        const meta = tools.describe(call.function.name);
        return {
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
          ...(meta.source === "mcp"
            ? { source: meta.source, server: meta.server, tool: meta.tool }
            : {}),
        };
      });
      const toolCalls = storedCalls.map((call) => ({
        id: call.id,
        name: call.name,
        ...(call.source === "mcp"
          ? { source: call.source, server: call.server, tool: call.tool }
          : {}),
      }));

      store.append({
        type: "assistant_message",
        content: msg.content ?? null,
        toolCalls: storedCalls,
      });

      messages.push({
        role: "assistant",
        content: msg.content,
        tool_calls: msg.tool_calls,
      });
      messageSeqs.push(store.lastSeq);

      emit({ type: "assistant", content: msg.content ?? null, toolCalls });

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        lastReply = msg.content ?? "";
        store.append({ type: "run_end", reason: "completed" });
        emit({ type: "done", reply: lastReply, steps: step });
        return { reply: lastReply, steps: step };
      }

      for (const call of msg.tool_calls) {
        throwIfAborted(signal);
        const name = call.function.name;
        const rawArgs = call.function.arguments;

        let result: string;
        let args: Record<string, unknown> = {};
        const signature = callSignature(name, rawArgs);
        try {
          const check = repeatGuard.inspect(signature, step);

          if (check.repeated) {
            result = formatRepeatBlocked(check, repeatGuard.windowSteps, step);
          } else {
            store.append({ type: "tool_started", toolCallId: call.id, name });
            args = JSON.parse(rawArgs) as Record<string, unknown>;
            emit({ type: "tool_start", step, toolCallId: call.id, name, args });
            result = await tools.execute(name, args);

            // 只把真正执行过的调用计入窗口；拒绝、参数错误不占用历史。
            if (wasExecuted(result)) {
              const digest = resultDigest(result);
              const prior = repeatGuard.findPrior(signature, digest);
              if (prior) {
                result +=
                  `\n\n[提示] 这次的结果与第 ${prior.step} 步完全相同，说明状态没有发生变化。`;
              }
              repeatGuard.record(signature, step, digest, result);
              // 成功写入等有进展的操作推进状态水位，
              // 让「改完再验证」不被判定成没有进展。
              if (isSuccessfulResult(result) && tools.isProgressTool(name, args)) {
                repeatGuard.markMutation(step, signature);
              }
            }
          }
        } catch (error: unknown) {
          result = `工具执行出错：${error instanceof Error ? error.message : String(error)}`;
        }

        const resultEvent = store.append({
          type: "tool_result",
          toolCallId: call.id,
          content: result,
        });

        messages.push({ role: "tool", tool_call_id: call.id, content: result });
        messageSeqs.push(resultEvent.seq);
        emit({ type: "tool_result", step, toolCallId: call.id, name, result });
      }
    }

    store.append({ type: "run_end", reason: "max_steps" });
    emit({ type: "max_steps", steps: maxSteps });
    return { reply: lastReply, steps: maxSteps };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      store.append({ type: "run_end", reason: "error", error: message });
    } catch {
      // 会话可能已关闭，忽略写入失败
    }
    throw error;
  } finally {
    permission.setAsk(undefined);
  }
}
