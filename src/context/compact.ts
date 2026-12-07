import { randomUUID } from "node:crypto";
import { findCutPoint } from "./cut.js";
import { buildSummaryMessage, isSummaryMessage } from "./messages.js";
import { extractFileOps, extractLoadedSkills, renderSummary } from "./spec.js";
import { generateSummary, type RawCompletion } from "./summary.js";
import { estimateMessagesTokens } from "./tokens.js";
import type { ChatMessage, CompactionRecord, ContextConfig, SummaryDoc } from "./types.js";
import { buildFallbackDoc } from "./spec.js";

export interface CompactionDeps {
  config: ContextConfig;
  completion: RawCompletion;
}

export interface CompactionOutcome {
  record: CompactionRecord;
  messages: ChatMessage[];
}

/** 正常压缩：切点 + 一次/两次摘要 + 校验兜底，失败时返回 null（不改上下文）。 */
export async function compactMessages(
  messages: readonly ChatMessage[],
  deps: CompactionDeps,
  previous?: CompactionRecord,
): Promise<CompactionOutcome | null> {
  const cut = findCutPoint(messages, deps.config.keepRecentTokens);
  if (cut === null) return null;

  const prefix = messages.slice(0, cut);
  const result = await generateSummary(prefix, {
    completion: deps.completion,
    ...(previous ? { previousDoc: previous.doc } : {}),
  });
    const summaryText = renderSummary(result.doc, extractFileOps(prefix), extractLoadedSkills(prefix));
  const nextMessages = replacePrefixWithSummary(messages, cut, summaryText);

  return {
    record: makeRecord({
      summaryText,
      doc: result.doc,
      firstKeptIndex: cut,
      tokensBefore: estimateMessagesTokens(messages),
      tokensAfter: estimateMessagesTokens(nextMessages),
      degraded: result.degraded,
      degradedReason: result.degradedReason,
    }),
    messages: nextMessages,
  };
}

/**
 * 降级：连续压缩失败时，丢弃最旧的消息，用代码构造的最小摘要补位。
 * 选择切点时优先保留尽量多的消息，只要压缩后能落回阈值以内。
 */
export function degradeMessages(
  messages: readonly ChatMessage[],
  deps: CompactionDeps,
  reason: string,
): CompactionOutcome | null {
  const userIndices: number[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" && !isSummaryMessage(message)) userIndices.push(index);
  });
  if (userIndices.length === 0) return null;

  const threshold = deps.config.contextWindow - deps.config.reserveTokens;
  let last: CompactionOutcome | null = null;

  for (const cut of userIndices) {
    if (cut <= 0) continue;
    const prefix = messages.slice(0, cut);
    const doc = buildFallbackDoc(prefix, reason);
    const summaryText = renderSummary(doc, extractFileOps(prefix), extractLoadedSkills(prefix));
    const nextMessages = replacePrefixWithSummary(messages, cut, summaryText);

    last = {
      record: makeRecord({
        summaryText,
        doc,
        firstKeptIndex: cut,
        tokensBefore: estimateMessagesTokens(messages),
        tokensAfter: estimateMessagesTokens(nextMessages),
        degraded: true,
        degradedReason: reason,
      }),
      messages: nextMessages,
    };
    if (estimateMessagesTokens(nextMessages) <= threshold) return last;
  }

  return last;
}

function replacePrefixWithSummary(
  messages: readonly ChatMessage[],
  cut: number,
  summaryText: string,
): ChatMessage[] {
  let systemCount = 0;
  while (systemCount < messages.length && messages[systemCount].role === "system") systemCount++;
  return [
    ...messages.slice(0, systemCount),
    buildSummaryMessage(summaryText),
    ...messages.slice(Math.max(cut, systemCount)),
  ];
}

function makeRecord(input: {
  summaryText: string;
  doc: SummaryDoc;
  firstKeptIndex: number;
  tokensBefore: number;
  tokensAfter: number;
  degraded: boolean;
  degradedReason?: string;
}): CompactionRecord {
  return {
    id: randomUUID(),
    summaryText: input.summaryText,
    doc: input.doc,
    firstKeptIndex: input.firstKeptIndex,
    tokensBefore: input.tokensBefore,
    tokensAfter: input.tokensAfter,
    degraded: input.degraded,
    ...(input.degradedReason ? { degradedReason: input.degradedReason } : {}),
    createdAt: Date.now(),
  };
}
