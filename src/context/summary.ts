import type OpenAI from "openai";
import {
  buildFallbackDoc,
  buildSummaryPrompt,
  emptyDoc,
  MAX_DECISION_ITEMS,
  MAX_DONE_ITEMS,
  MAX_GOAL_HISTORY,
  renderSummaryBody,
  serializeConversation,
  type SummaryPrompt,
  validateSummary,
} from "./spec.js";
import type { ChatMessage, SummaryDoc } from "./types.js";

export type RawCompletion = (system: string, user: string) => Promise<string | null>;

export interface SummaryResult {
  doc: SummaryDoc;
  degraded: boolean;
  degradedReason?: string;
}

export interface GenerateSummaryOptions {
  completion: RawCompletion;
  previousDoc?: SummaryDoc;
}

export function createModelCompletion(client: OpenAI, model: string, maxTokens: number): RawCompletion {
  return async (system, user) => {
    const response = await client.chat.completions.create({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
    });
    return response.choices[0]?.message?.content ?? null;
  };
}

/**
 * 生成摘要：先按 spec 校验；失败修复一次；仍失败则代码构造最小合格摘要并标记 degraded。
 * 任何情况下都不抛异常（调用方据此保留原历史）。
 */
export async function generateSummary(
  messages: readonly ChatMessage[],
  options: GenerateSummaryOptions,
): Promise<SummaryResult> {
  const previous = options.previousDoc;
  const prompt = buildSummaryPrompt({
    conversation: serializeConversation(messages),
    ...(previous ? { previousSummary: renderSummaryBody(previous) } : {}),
  });

  const first = await safeComplete(options.completion, prompt);
  const firstCheck = first.raw === null ? null : validateSummary(first.raw);
  if (firstCheck && firstCheck.ok) {
    return { doc: previous ? mergeDocs(previous, firstCheck.doc) : firstCheck.doc, degraded: false };
  }

  const firstErrors =
    firstCheck && !firstCheck.ok
      ? firstCheck.errors
      : [first.error ?? "模型调用失败或返回空响应"];
  const repairPrompt: SummaryPrompt = {
    system: prompt.system,
    user: [
      prompt.user,
      "",
      "上一次输出未通过校验：",
      ...firstErrors.map((error) => `- ${error}`),
      "",
      "请重新输出完整的摘要，严格遵守格式，不要输出任何解释或代码围栏。",
    ].join("\n"),
  };
  const second = await safeComplete(options.completion, repairPrompt);
  const secondCheck = second.raw === null ? null : validateSummary(second.raw);
  if (secondCheck && secondCheck.ok) {
    return { doc: previous ? mergeDocs(previous, secondCheck.doc) : secondCheck.doc, degraded: false };
  }

  const reason =
    secondCheck && !secondCheck.ok
      ? secondCheck.errors.join("；")
      : second.error ?? "模型调用失败或返回空响应";
  const fallback = buildFallbackDoc(messages, reason);
  return {
    doc: mergeDocs(previous ?? emptyDoc(), fallback),
    degraded: true,
    degradedReason: reason,
  };
}

interface CompletionOutcome {
  raw: string | null;
  error?: string;
}

async function safeComplete(completion: RawCompletion, prompt: SummaryPrompt): Promise<CompletionOutcome> {
  try {
    return { raw: await completion(prompt.system, prompt.user) };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[上下文压缩] 摘要请求失败：${message}`);
    return { raw: null, error: message };
  }
}

/**
 * 合并增量摘要：
 * - done / constraints / criticalContext：追加去重；
 * - decisions：按 id 合并，显式 resolved 的删除，超过上限淘汰最旧；
 * - goal：允许模型扩展，旧值进 goalHistory；
 * - inProgress / blocked / nextSteps：用模型给出的当前状态替换。
 */
export function mergeDocs(previous: SummaryDoc, next: SummaryDoc): SummaryDoc {
  const doc: SummaryDoc = {
    goal: previous.goal,
    goalHistory: [...previous.goalHistory],
    constraints: [...previous.constraints],
    done: [...previous.done],
    inProgress: [...previous.inProgress],
    blocked: [...previous.blocked],
    decisions: previous.decisions.map((decision) => ({ ...decision })),
    nextSteps: [...previous.nextSteps],
    criticalContext: [...previous.criticalContext],
  };

  const nextGoal = next.goal.trim();
  if (nextGoal && nextGoal !== doc.goal) {
    if (doc.goal) {
      doc.goalHistory = [...doc.goalHistory, doc.goal].slice(-MAX_GOAL_HISTORY);
    }
    doc.goal = nextGoal;
  }

  doc.constraints = union(doc.constraints, next.constraints);
  doc.done = union(doc.done, next.done).slice(-MAX_DONE_ITEMS);
  doc.inProgress = [...next.inProgress];
  doc.blocked = [...next.blocked];
  doc.nextSteps = [...next.nextSteps];

  const byId = new Map<string, SummaryDoc["decisions"][number]>();
  for (const decision of doc.decisions) byId.set(decision.id, decision);
  for (const decision of next.decisions) {
    if (decision.resolved) {
      byId.delete(decision.id);
      continue;
    }
    byId.set(decision.id, { ...decision });
  }
  doc.decisions = [...byId.values()].slice(-MAX_DECISION_ITEMS);

  doc.criticalContext = union(doc.criticalContext, next.criticalContext);
  return doc;
}

function union(previous: readonly string[], next: readonly string[]): string[] {
  const seen = new Set(previous);
  const result = [...previous];
  for (const item of next) {
    const value = item.trim();
    if (value && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}
