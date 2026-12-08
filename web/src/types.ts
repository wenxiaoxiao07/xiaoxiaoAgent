export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

export type ToolStatus = "pending" | "running" | "ok" | "error" | "denied";

export interface TimelineTool {
  id: string;
  name: string;
  /** 工具入参 JSON（美化后） */
  args: string;
  result?: string;
  status: ToolStatus;
  startedAt?: number;
  finishedAt?: number;
}

export interface TimelineStep {
  index: number;
  thinking: string;
  tools: TimelineTool[];
  startedAt: number;
  finishedAt?: number;
}

export type NoticeKind = "compaction" | "max_steps" | "error" | "info";

export interface TimelineNotice {
  kind: NoticeKind;
  text: string;
  at: number;
  detail?: string;
}

export interface TimelineTurn {
  id: string;
  user: string;
  startedAt: number;
  finishedAt?: number;
  steps: TimelineStep[];
  answer: string;
  notices: TimelineNotice[];
  status: "running" | "done" | "error" | "aborted";
}

export type AgentEvent =
  | { type: "step"; step: number }
  | {
      type: "assistant";
      content: string | null;
      toolCalls: Array<{ id: string; name: string }>;
    }
  | {
      type: "tool_start";
      step: number;
      toolCallId: string;
      name: string;
      args: Record<string, unknown>;
    }
  | { type: "tool_result"; step: number; toolCallId: string; name: string; result: string }
  | {
      type: "compaction";
      tokensBefore: number;
      tokensAfter: number;
      degraded: boolean;
      messages: number;
    }
  | { type: "done"; reply: string; steps: number }
  | { type: "max_steps"; steps: number };

export interface ApprovalRequest {
  requestId: string;
  sessionId: string;
  name: string;
  args: Record<string, unknown>;
  rememberable: boolean;
  timeoutMs: number;
}

export type ConnectionStatus = "connecting" | "online" | "offline";

export interface SessionDetail {
  sessionId: string;
  timeline: TimelineTurn[];
}

export interface ServerMessage {
  type: string;
  [key: string]: unknown;
}
