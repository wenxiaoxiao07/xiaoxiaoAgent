import type { ChatMessage, ContextConfig, TokenUsageInfo } from "./types.js";

/**
 * 中文保守系数：1 个字符约 0.75 token。
 * 英文实际约 0.25，这里刻意高估，宁可早触发压缩也不要撞窗口。
 */
export const TOKENS_PER_CHAR = 0.75;

export function textTokens(text: string): number {
  return Math.ceil(text.length * TOKENS_PER_CHAR);
}

/** 兼容 string 与多段 content（text part）。 */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (part && typeof part === "object" && "text" in part) {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

export function estimateMessageTokens(message: ChatMessage): number {
  let chars = 8; // role、分隔符等协议开销
  if ("content" in message) chars += contentText(message.content).length;
  if (message.role === "assistant" && message.tool_calls) {
    for (const call of message.tool_calls) {
      chars += call.id.length + call.function.name.length + call.function.arguments.length;
    }
  }
  if ("name" in message && typeof message.name === "string") chars += message.name.length;
  return Math.ceil(chars * TOKENS_PER_CHAR);
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/**
 * 有 usage 时：prompt_tokens 覆盖了 system、工具 schema 和前 messageCount 条消息，
 * 只需再估算之后追加的消息；没有 usage 时退化为全文估算 + schema 开销。
 */
export function estimateContextTokens(
  messages: readonly ChatMessage[],
  options: { usage?: TokenUsageInfo; extraChars?: number } = {},
): number {
  const { usage, extraChars = 0 } = options;
  if (usage && usage.promptTokens > 0) {
    const start = Math.min(Math.max(usage.messageCount, 0), messages.length);
    return usage.promptTokens + estimateMessagesTokens(messages.slice(start));
  }
  return estimateMessagesTokens(messages) + Math.ceil(extraChars * TOKENS_PER_CHAR);
}

export function shouldCompact(tokens: number, config: ContextConfig): boolean {
  return tokens > config.contextWindow - config.reserveTokens;
}
