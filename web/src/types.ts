export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

export interface UiToolCall {
  id: string;
  name: string;
  args: string;
}

export interface UiMessage {
  role: "user" | "assistant" | "tool" | "summary" | "notice" | "error";
  content: string;
  toolCalls?: UiToolCall[];
  toolCallId?: string;
  name?: string;
  args?: string;
}

export type AgentEvent =
  | { type: "step"; step: number }
  | { type: "assistant"; content: string | null; toolCalls: Array<{ id: string; name: string }> }
  | { type: "tool_start"; step: number; toolCallId: string; name: string; args: Record<string, unknown> }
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

export interface ServerMessage {
  type: string;
  [key: string]: unknown;
}
