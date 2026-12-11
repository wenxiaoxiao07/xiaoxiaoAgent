import type { SummaryDoc } from "../context/types.js";
import type { Plan } from "../plan/types.js";

export const SESSION_SCHEMA_VERSION = 1;

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: string;
  /** 工具来源；旧会话没有这个字段，按内置工具处理。 */
  source?: "builtin" | "mcp";
  server?: string;
  tool?: string;
}

export interface SessionStartPayload {
  type: "session_start";
  model: string;
  workspace: string;
}

export interface UserMessagePayload {
  type: "user_message";
  content: string;
  /** 系统写入的执行指令（如“执行已批准的计划”），不在界面上显示为用户消息。 */
  hidden?: boolean;
}

export interface AssistantMessagePayload {
  type: "assistant_message";
  content: string | null;
  toolCalls: ToolCallRecord[];
}

export interface ToolStartedPayload {
  type: "tool_started";
  toolCallId: string;
  name: string;
}

export interface ToolResultPayload {
  type: "tool_result";
  toolCallId: string;
  content: string;
}

export interface CompactionPayload {
  type: "compaction";
  /** 被摘要覆盖的最后一条消息事件的 seq，重放时丢掉 <= 它的消息 */
  replacedThroughSeq: number;
  summaryText: string;
  doc: SummaryDoc;
  tokensBefore: number;
  tokensAfter: number;
  degraded: boolean;
  degradedReason?: string;
}

export interface RunEndPayload {
  type: "run_end";
  reason: "completed" | "max_steps" | "error" | "plan_submitted" | "plan_executed";
  error?: string;
}

export interface PlanSnapshotPayload {
  type: "plan_snapshot";
  plan: Plan;
}

export interface PlanDecisionPayload {
  type: "plan_decision";
  planId: string;
  revision: number;
  decision: "approved" | "rejected";
  reason?: string;
}

export type SessionPayload =
  | SessionStartPayload
  | UserMessagePayload
  | AssistantMessagePayload
  | ToolStartedPayload
  | ToolResultPayload
  | CompactionPayload
  | PlanSnapshotPayload
  | PlanDecisionPayload
  | RunEndPayload;

export type SessionEvent = SessionPayload & {
  v: typeof SESSION_SCHEMA_VERSION;
  seq: number;
  ts: string;
};

/** runLoop 只需要追加事件和读取 seq；子智能体用内存实现即可。 */
export interface SessionEventSink {
  readonly lastSeq: number;
  append(payload: SessionPayload): SessionEvent;
  close(): void;
}

export interface PendingToolCall {
  toolCallId: string;
  name: string;
  /** started：执行到一半崩溃，结果未知；not_started：还没执行，可以安全重试 */
  status: "started" | "not_started";
}

export interface StoredSession {
  sessionId: string;
  path: string;
  mtime: number;
}
