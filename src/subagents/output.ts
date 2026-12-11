import { MAX_SUMMARY_CHARS, type ParsedSubagentReply } from "./types.js";

function asStringArray(value: unknown, limit = 20): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim().slice(0, 1_000))
    .slice(0, limit);
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  for (const candidate of [withoutFence, trimmed]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续尝试截取第一个 { 到最后一个 }
    }
  }
  const start = withoutFence.indexOf("{");
  const end = withoutFence.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(withoutFence.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function mapStatus(raw: unknown): ParsedSubagentReply["status"] {
  if (raw === "ok" || raw === "completed") return "completed";
  if (raw === "need_context" || raw === "needs_context") return "needs_context";
  if (raw === "failed" || raw === "error") return "failed";
  return "partial";
}

/**
 * 子智能体输出是不可信文本：只提取约定字段，解析失败时降级为 partial，
 * 仍然把原文摘要交给主 Agent，避免整批任务因为格式问题直接丢失。
 */
export function parseSubagentReply(reply: string): ParsedSubagentReply {
  const parsed = extractJson(reply);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const summary = reply.trim().slice(0, MAX_SUMMARY_CHARS) || "(子智能体没有返回内容)";
    return {
      status: "partial",
      summary,
      findings: [],
      changedFiles: [],
      tests: [],
      openQuestions: [],
      neededContext: [],
      parseFallback: true,
    };
  }

  const record = parsed as Record<string, unknown>;
  const summary =
    typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim().slice(0, MAX_SUMMARY_CHARS)
      : reply.trim().slice(0, MAX_SUMMARY_CHARS) || "(子智能体没有返回摘要)";

  return {
    status: mapStatus(record.status),
    summary,
    findings: asStringArray(record.findings),
    changedFiles: asStringArray(record.changedFiles),
    tests: asStringArray(record.tests),
    openQuestions: asStringArray(record.openQuestions),
    neededContext: asStringArray(record.neededContext),
    parseFallback: false,
  };
}
