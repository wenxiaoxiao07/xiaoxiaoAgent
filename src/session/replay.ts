import { buildSummaryMessage } from "../context/messages.js";
import type { ChatMessage, CompactionRecord } from "../context/types.js";
import type { Plan } from "../plan/types.js";
import type { PendingToolCall, SessionEvent } from "./types.js";

export interface ReplayState {
  messages: ChatMessage[];
  /** 与 messages 一一对应：每条消息来自哪个事件 seq（system 为 0，摘要为 compaction 事件的 seq） */
  messageSeqs: number[];
  pending: PendingToolCall[];
  lastCompaction?: CompactionRecord;
  /** 最近一次计划快照；旧会话没有。 */
  plan?: Plan;
}

/** 把事件流重放成消息数组；compaction 事件会替换掉被覆盖的历史。 */
export function replaySession(events: readonly SessionEvent[], systemPrompt: string): ReplayState {
  const messages: ChatMessage[] = [{ role: "system", content: systemPrompt }];
  const messageSeqs: number[] = [0];

  const started = new Set<string>();
  const results = new Set<string>();
  let lastAssistantCalls: Array<{ id: string; name: string }> = [];
  let lastCompaction: CompactionRecord | undefined;
  let plan: Plan | undefined;

  for (const event of events) {
    switch (event.type) {
      case "user_message":
        messages.push({ role: "user", content: event.content });
        messageSeqs.push(event.seq);
        break;

      case "assistant_message": {
        const calls = event.toolCalls ?? [];
        const assistant: ChatMessage = {
          role: "assistant",
          content: event.content,
          ...(calls.length > 0
            ? {
                tool_calls: calls.map((call) => ({
                  id: call.id,
                  type: "function" as const,
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        };
        messages.push(assistant);
        messageSeqs.push(event.seq);
        lastAssistantCalls = calls.map((call) => ({ id: call.id, name: call.name }));
        break;
      }

      case "tool_started":
        started.add(event.toolCallId);
        break;

      case "tool_result":
        results.add(event.toolCallId);
        messages.push({ role: "tool", tool_call_id: event.toolCallId, content: event.content });
        messageSeqs.push(event.seq);
        break;

      case "compaction": {
        const keptMessages: ChatMessage[] = [messages[0]];
        const keptSeqs: number[] = [0];
        for (let index = 1; index < messages.length; index++) {
          if (messageSeqs[index] > event.replacedThroughSeq) {
            keptMessages.push(messages[index]);
            keptSeqs.push(messageSeqs[index]);
          }
        }

        messages.length = 0;
        messageSeqs.length = 0;
        messages.push(keptMessages[0]);
        messageSeqs.push(0);
        messages.push(buildSummaryMessage(event.summaryText));
        messageSeqs.push(event.seq);
        for (let index = 1; index < keptMessages.length; index++) {
          messages.push(keptMessages[index]);
          messageSeqs.push(keptSeqs[index]);
        }

        lastCompaction = {
          id: `event-${event.seq}`,
          summaryText: event.summaryText,
          doc: event.doc,
          firstKeptIndex: 0,
          tokensBefore: event.tokensBefore,
          tokensAfter: event.tokensAfter,
          degraded: event.degraded,
          createdAt: Date.parse(event.ts) || Date.now(),
          ...(event.degradedReason ? { degradedReason: event.degradedReason } : {}),
        };
        break;
      }

      case "plan_snapshot":
        plan = event.plan;
        break;

      case "plan_decision":
        // 计划快照已包含批准/拒绝后的状态；决策事件只用于审计与旧版本兼容。
        break;

      default:
        break;
    }
  }

  const pending: PendingToolCall[] = [];
  for (const call of lastAssistantCalls) {
    if (results.has(call.id)) continue;
    pending.push({
      toolCallId: call.id,
      name: call.name,
      status: started.has(call.id) ? "started" : "not_started",
    });
  }

  return { messages, messageSeqs, pending, ...(lastCompaction ? { lastCompaction } : {}), ...(plan ? { plan } : {}) };
}

/** 崩溃恢复时补的合成工具结果：只给模型状态，不替它重试。 */
export function pendingResultContent(pending: PendingToolCall): string {
  if (pending.status === "started") {
    return (
      "[上次运行在此中断：这条工具调用已开始执行，但结果没有记录下来，结果未知。]" +
      "请先检查当前状态（例如读取目标文件、列目录、查看 git diff），确认后再决定是否重试，不要盲目重跑。"
    );
  }
  return (
    "[上次运行在此中断：这条工具调用尚未执行。]" +
    "如果仍然需要，可以安全地重试。"
  );
}
