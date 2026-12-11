import type { SessionEvent } from "../session/types.js";

/**
 * 会话事件流 → 前端「执行轨迹」。
 *
 * 与按消息重放（replaySession）不同，这里保留完整的执行过程：
 * 每一步的思考、工具调用、参数、结果、耗时，以及压缩、达到步数上限等提示。
 * 历史回放与实时运行共用同一份前端数据结构，保证两边的展示一致。
 */

export type TimelineToolStatus = "pending" | "running" | "ok" | "error" | "denied" | "blocked";

export interface TimelineTool {
  id: string;
  name: string;
  /** mcp = 来自 MCP Server；旧会话没有该字段，按内置工具展示。 */
  source?: "builtin" | "mcp";
  server?: string;
  /** MCP Server 内的原始工具名 */
  tool?: string;
  /** 工具入参的原始 JSON 字符串（美化后） */
  args: string;
  result?: string;
  status: TimelineToolStatus;
  startedAt?: number;
  finishedAt?: number;
}

export interface TimelineStep {
  /** 本轮任务内的第几步（从 1 开始） */
  index: number;
  thinking: string;
  tools: TimelineTool[];
  startedAt: number;
  finishedAt?: number;
}

export type TimelineNoticeKind = "compaction" | "max_steps" | "error" | "info";

export interface TimelineNotice {
  kind: TimelineNoticeKind;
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

function timeOf(event: SessionEvent): number {
  const parsed = Date.parse(event.ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 根据工具输出判断状态：权限拒绝、执行报错、正常完成。 */
export function toolStatusFromResult(result: string): TimelineToolStatus {
  if (result.startsWith("重复调用")) {
    return "blocked";
  }
  if (result.startsWith("用户拒绝了这次操作") || result.startsWith("拒绝访问")) {
    return "denied";
  }
  if (
    result.startsWith("工具执行出错") ||
    result.startsWith("命令执行出错") ||
    result.startsWith("命令超时") ||
    result.startsWith("读取失败") ||
    result.startsWith("写入失败") ||
    result.startsWith("未知技能") ||
    result.startsWith("参数错误") ||
    result.startsWith("[MCP 工具返回错误]")
  ) {
    return "error";
  }
  return "ok";
}

export function buildTimeline(
  events: readonly SessionEvent[],
  options: { live?: boolean } = {},
): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  let turn: TimelineTurn | undefined;
  /** toolCallId → 所在步骤，用于把结果挂回原来的位置 */
  let toolIndex = new Map<string, { step: TimelineStep; tool: TimelineTool }>();

  const finish = (
    status: TimelineTurn["status"],
    at: number,
    notice?: Omit<TimelineNotice, "at">,
  ) => {
    if (!turn) return;
    if (turn.status !== "running") return;
    turn.status = status;
    turn.finishedAt = at || turn.startedAt;
    if (notice) turn.notices.push({ ...notice, at: turn.finishedAt });
  };

  for (const event of events) {
    switch (event.type) {
      case "user_message": {
        // 上一条用户消息没有 run_end（进程崩溃/断电）：标注出来，接着展示新任务。
        finish("aborted", timeOf(event), {
          kind: "error",
          text: "上一次运行没有正常结束（会话可能在执行中断开）。",
        });
        turn = {
          id: `turn-${event.seq}`,
          user: event.content,
          ...(event.hidden ? { hiddenUser: true } : {}),
          startedAt: timeOf(event),
          steps: [],
          answer: "",
          notices: [],
          status: "running",
        };
        turns.push(turn);
        toolIndex = new Map();
        break;
      }

      case "assistant_message": {
        if (!turn) break;
        const calls = event.toolCalls ?? [];
        if (calls.length === 0) {
          turn.answer = event.content ?? "";
          break;
        }
        const step: TimelineStep = {
          index: turn.steps.length + 1,
          thinking: event.content ?? "",
          tools: calls.map((call) => ({
            id: call.id,
            name: call.name,
            ...(call.source ? { source: call.source } : {}),
            ...(call.server ? { server: call.server } : {}),
            ...(call.tool ? { tool: call.tool } : {}),
            args: prettyJson(call.arguments),
            status: "pending" as const,
          })),
          startedAt: timeOf(event),
        };
        turn.steps.push(step);
        for (const tool of step.tools) toolIndex.set(tool.id, { step, tool });
        break;
      }

      case "tool_started": {
        const entry = toolIndex.get(event.toolCallId);
        if (!entry) break;
        entry.tool.status = "running";
        entry.tool.startedAt = timeOf(event);
        break;
      }

      case "tool_result": {
        let entry = toolIndex.get(event.toolCallId);
        if (!entry) {
          // 会话恢复时补写的合成结果、或旧版本事件：挂到最后一个步骤上。
          if (!turn) break;
          let step = turn.steps[turn.steps.length - 1];
          if (!step) {
            step = { index: 1, thinking: "", tools: [], startedAt: timeOf(event) };
            turn.steps.push(step);
          }
          const tool: TimelineTool = {
            id: event.toolCallId,
            name: "tool",
            args: "",
            status: "pending",
          };
          step.tools.push(tool);
          entry = { step, tool };
          toolIndex.set(event.toolCallId, entry);
        }
        entry.tool.result = event.content;
        entry.tool.finishedAt = timeOf(event);
        entry.tool.status = toolStatusFromResult(event.content);
        entry.step.finishedAt = timeOf(event);
        break;
      }

      case "compaction": {
        if (!turn) break;
        turn.notices.push({
          kind: "compaction",
          text: `上下文已压缩：${event.tokensBefore} → ${event.tokensAfter} tokens`,
          at: timeOf(event),
          detail: event.summaryText,
        });
        break;
      }

      case "run_end": {
        if (!turn) break;
        if (event.reason === "error") {
          finish("error", timeOf(event), {
            kind: "error",
            text: event.error ? `运行失败：${event.error}` : "运行失败",
          });
        } else if (event.reason === "max_steps") {
          finish("done", timeOf(event), {
            kind: "max_steps",
            text: "已达到最大步数，任务可能没有全部完成。",
          });
        } else {
          finish("done", timeOf(event));
        }
        break;
      }

      default:
        break;
    }
  }

  // 会话在运行中结束（没有 run_end）且不是现场运行中的会话：说明执行被中断。
  if (turn && turn.status === "running" && !options.live) {
    finish("aborted", turn.startedAt, {
      kind: "error",
      text: "运行未正常结束，结果可能不完整。",
    });
  }

  return turns;
}

function prettyJson(raw: string): string {
  if (!raw) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
