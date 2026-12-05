import type OpenAI from "openai";

/** 与 OpenAI SDK 的消息类型保持一致，避免各模块各自定义。 */
export type ChatMessage = OpenAI.ChatCompletionMessageParam;

export interface DecisionItem {
  id: string;
  decision: string;
  rationale: string;
  resolved?: boolean;
}

/** 结构化摘要：语义部分由模型产出，合并时由代码保留关键条目。 */
export interface SummaryDoc {
  goal: string;
  goalHistory: string[];
  constraints: string[];
  done: string[];
  inProgress: string[];
  blocked: string[];
  decisions: DecisionItem[];
  nextSteps: string[];
  criticalContext: string[];
}

/** 从工具调用里机械提取的元数据，模型无权修改。 */
export interface FileOps {
  readFiles: string[];
  modifiedFiles: string[];
  commands: string[];
}

export interface CompactionRecord {
  id: string;
  /** 渲染后的 Markdown，直接注入上下文。 */
  summaryText: string;
  /** 结构化版本，下一次压缩合并时使用。 */
  doc: SummaryDoc;
  /** 压缩后保留消息在旧数组中的起始下标（调试用）。 */
  firstKeptIndex: number;
  tokensBefore: number;
  tokensAfter: number;
  degraded: boolean;
  degradedReason?: string;
  createdAt: number;
}

export interface ContextConfig {
  contextWindow: number;
  reserveTokens: number;
  keepRecentTokens: number;
}

/** 上一次请求的 usage，用于在它之后只估算新增消息。 */
export interface TokenUsageInfo {
  promptTokens: number;
  messageCount: number;
}
