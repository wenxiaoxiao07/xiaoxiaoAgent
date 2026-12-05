import { isSummaryMessage } from "./messages.js";
import { estimateMessageTokens } from "./tokens.js";
import type { ChatMessage } from "./types.js";

/**
 * 合法切点：user（非摘要消息）或 assistant。
 * tool 消息永远不能作为切点，否则会把它和前面的 tool_calls 拆开。
 * 切在 assistant（哪怕带 tool_calls）是安全的：它的 tool 结果都在它后面。
 */
export function isValidCutPoint(messages: readonly ChatMessage[], index: number): boolean {
  if (index <= 0 || index >= messages.length) return false;
  const message = messages[index];
  if (message.role === "user") return !isSummaryMessage(message);
  return message.role === "assistant";
}

/**
 * 从尾部向前累计 token，达到 keepRecentTokens 后取切点；
 * 至少保留最近两个完整 turn（对话本身不足 3 个 turn 时退化为安全边界切分，
 * 否则单任务场景永远无法压缩）。
 */
export function findCutPoint(
  messages: readonly ChatMessage[],
  keepRecentTokens: number,
): number | null {
  if (messages.length === 0) return null;
  const firstNonSystem = messages.findIndex((message) => message.role !== "system");
  if (firstNonSystem < 0) return null;

  const realUserIndices: number[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" && !isSummaryMessage(message)) realUserIndices.push(index);
  });
  if (realUserIndices.length === 0) return null;

  const firstUser = realUserIndices[0];
  const keepTwoTurnsFloor =
    realUserIndices.length >= 3 ? realUserIndices[realUserIndices.length - 2] : null;

  let accumulated = 0;
  let candidate = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    accumulated += estimateMessageTokens(messages[index]);
    if (accumulated >= keepRecentTokens) {
      candidate = index;
      break;
    }
  }
  if (candidate < 0) return null;

  let cut = keepTwoTurnsFloor === null ? candidate : Math.min(candidate, keepTwoTurnsFloor);

  // 从候选位置向前回退到最近的合法边界；回退只会保留更多消息，不会拆散工具组。
  while (cut > 0 && !isValidCutPoint(messages, cut)) cut--;

  if (cut <= firstUser || cut <= firstNonSystem) return null;
  return cut;
}
