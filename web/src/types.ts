export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

export type ToolStatus = "pending" | "running" | "ok" | "error" | "denied" | "blocked";

export interface TimelineTool {
  id: string;
  name: string;
  /** mcp = 来自 MCP Server；内置工具 / 旧会话没有这个字段。 */
  source?: "builtin" | "mcp";
  server?: string;
  /** MCP Server 内的原始工具名 */
  tool?: string;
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
  hiddenUser?: boolean;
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
      toolCalls: Array<{
        id: string;
        name: string;
        source?: "builtin" | "mcp";
        server?: string;
        tool?: string;
      }>;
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
  | { type: "plan_state"; plan: Plan }
  | { type: "max_steps"; steps: number };

export interface ApprovalRequest {
  requestId: string;
  sessionId: string;
  name: string;
  args: Record<string, unknown>;
  rememberable: boolean;
  timeoutMs: number;
  meta?: {
    source: "builtin" | "mcp";
    server?: string;
    tool?: string;
    agent?: {
      id: string;
      role: "main" | "explore" | "worker";
      goal?: string;
    };
  };
}

export type ConnectionStatus = "connecting" | "online" | "offline";

export type PlanStatus =
  | "draft"
  | "submitted"
  | "approved"
  | "executing"
  | "completed"
  | "blocked"
  | "abandoned";

export type PlanStepStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "blocked";

export interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  status: PlanStepStatus;
  files: string[];
  commands?: string[];
  acceptance: string;
  risk?: string;
  dependsOn?: string[];
  evidence?: string[];
  blockedReason?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface Plan {
  planId: string;
  sessionId: string;
  parentPlanId?: string;
  goal: string;
  assumptions: string[];
  steps: PlanStep[];
  status: PlanStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  rejectedReason?: string;
}

export interface SessionDetail {
  sessionId: string;
  timeline: TimelineTurn[];
  plan?: Plan;
}

export type McpServerState = "disabled" | "connecting" | "ready" | "error" | "closed";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  transport: "stdio" | "streamable-http";
  toolCount: number;
  error?: string;
}

export interface McpSnapshot {
  configPath: string;
  configError?: string;
  warnings: string[];
  servers: McpServerStatus[];
}

export interface ServerMessage {
  type: string;
  [key: string]: unknown;
}
