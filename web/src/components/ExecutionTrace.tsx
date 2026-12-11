import { useState } from "react";
import type { TimelineNotice, TimelineTool, TimelineTurn, ToolStatus } from "../types";
import {
  describeTool,
  formatDuration,
  formatToolDuration,
} from "../lib/timeline";
import { Icon, type IconName } from "./Icon";
import { Markdown } from "./Markdown";

interface ExecutionTraceProps {
  turn: TimelineTurn;
  /** 是否为最新一轮：最新一轮默认展开，旧轮默认收起。 */
  latest: boolean;
  now: number;
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  pending: "等待执行",
  running: "执行中",
  ok: "完成",
  error: "失败",
  denied: "已拒绝",
  blocked: "重复已跳过",
};

const KIND_ICON: Record<string, IconName> = {
  read: "file",
  write: "pencil",
  shell: "terminal",
  skill: "book",
  mcp: "wrench",
  delegate: "sparkles",
  plan: "list",
  other: "wrench",
};

function StatusDot({ status }: { status: ToolStatus }) {
  if (status === "running") return <span className="mini-spinner" aria-label="执行中" />;
  if (status === "ok") {
    return (
      <span className="tool-status-icon is-ok" aria-label="完成">
        <Icon name="check" size={12} />
      </span>
    );
  }
  if (status === "error" || status === "denied" || status === "blocked") {
    return (
      <span
        className={`tool-status-icon ${status === "denied" ? "is-denied" : status === "blocked" ? "is-blocked" : "is-error"}`}
        aria-label={STATUS_LABEL[status]}
      >
        <Icon name="x" size={12} />
      </span>
    );
  }
  return <span className="tool-status-icon is-pending" aria-label="等待执行" />;
}

interface DelegateRowView {
  key: string;
  type: string;
  goal: string;
  status: string;
  summary: string;
  changedFiles: string[];
  tracePath?: string;
  error?: string;
  steps?: number;
  durationMs?: number;
}

interface DelegateView {
  reason: string;
  rows: DelegateRowView[];
}

const DELEGATE_STATUS: Record<string, string> = {
  completed: "完成",
  partial: "部分完成",
  needs_context: "需要补充",
  failed: "失败",
  running: "执行中",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseRecord(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

/** 把 delegate_task 的参数/结果解析成按任务分组的卡片数据。 */
function readDelegate(tool: TimelineTool): DelegateView {
  const args = parseRecord(tool.args) ?? {};
  const result = parseRecord(tool.result) ?? {};
  const tasks = Array.isArray(args.tasks) ? args.tasks.map(asRecord).filter(Boolean) : [];
  const results = Array.isArray(result.results) ? result.results.map(asRecord).filter(Boolean) : [];
  const rows = tasks.map((task, index) => {
    const item = results[index] ?? results.find((entry) => entry?.id === task?.id) ?? null;
    const status = item ? asString(item.status) || "completed" : tool.status === "running" ? "running" : tool.status;
    return {
      key: `${asString(task?.id) || index}`,
      type: asString(task?.type) || "explore",
      goal: asString(task?.goal) || asString(item?.id) || "子任务",
      status,
      summary: asString(item?.summary),
      changedFiles: asStringArray(item?.changedFiles),
      tracePath: asString(item?.tracePath) || undefined,
      error: asString(item?.error) || undefined,
      steps: typeof item?.steps === "number" ? item.steps : undefined,
      durationMs: typeof item?.durationMs === "number" ? item.durationMs : undefined,
    };
  });
  return { reason: asString(args.reason), rows };
}

function DelegateDetail({ tool }: { tool: TimelineTool }) {
  const { reason, rows } = readDelegate(tool);
  if (rows.length === 0) {
    return <p className="delegate-empty">已收到派发请求，正在准备子任务…</p>;
  }
  return (
    <div className="delegate-detail">
      {reason ? <p className="delegate-reason">{reason}</p> : null}
      <div className="delegate-list">
        {rows.map((row) => (
          <div className={`delegate-row is-${row.status} is-${row.type}`} key={row.key}>
            <span className="delegate-type">{row.type === "worker" ? "worker" : "explore"}</span>
            <div className="delegate-body">
              <strong>{row.goal}</strong>
              {row.summary ? <p>{row.summary}</p> : null}
              {row.error ? <p className="delegate-error">{row.error}</p> : null}
              <div className="delegate-meta">
                {row.changedFiles.length > 0 ? <span>{row.changedFiles.length} 个文件改动</span> : null}
                {row.steps !== undefined ? <span>{row.steps} 步</span> : null}
                {row.durationMs !== undefined ? <span>{formatDuration(row.durationMs)}</span> : null}
                {row.tracePath ? <code title={row.tracePath}>{row.tracePath.split(/[\\/]/).pop()}</code> : null}
              </div>
            </div>
            <span className={`delegate-status is-${row.status}`}>
              {DELEGATE_STATUS[row.status] ?? row.status}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ToolRow({ tool }: { tool: TimelineTool }) {
  const [open, setOpen] = useState(false);
  const display = describeTool(tool);
  const duration = formatToolDuration(tool);
  const hasDetail = Boolean(tool.args || tool.result !== undefined || tool.status === "running");

  return (
    <div className={`tool-row is-${tool.status}`}>
      <button
        type="button"
        className="tool-head"
        onClick={() => hasDetail && setOpen((value) => !value)}
        aria-expanded={hasDetail ? open : undefined}
        disabled={!hasDetail}
      >
        <StatusDot status={tool.status} />
        <span className={`tool-kind kind-${display.kind}`}>
          <Icon name={KIND_ICON[display.kind] ?? "wrench"} size={14} />
        </span>
        {display.kind === "mcp" ? <span className="tool-source">MCP</span> : null}
        <span className="tool-title">{display.title}</span>
        {display.subtitle ? <code className="tool-subtitle">{display.subtitle}</code> : null}
        <span className="tool-tail">
          {duration ? <span className="tool-duration">{duration}</span> : null}
          {hasDetail ? <Icon name="chevron" size={14} className={`chevron${open ? " is-open" : ""}`} /> : null}
        </span>
      </button>

      {open ? (
        <div className="tool-detail">
          {display.kind === "delegate" ? <DelegateDetail tool={tool} /> : null}
          {tool.args && display.kind !== "delegate" ? (
            <div className="tool-detail-block">
              <span className="tool-detail-label">参数</span>
              <pre>{tool.args}</pre>
            </div>
          ) : null}
          {tool.result !== undefined && display.kind !== "delegate" ? (
            <div className="tool-detail-block">
              <span className="tool-detail-label">结果</span>
              <pre
                className={
                  tool.status === "error" || tool.status === "denied" || tool.status === "blocked"
                    ? "is-error"
                    : ""
                }
              >
                {tool.result.trim() || "（空）"}
              </pre>
            </div>
          ) : null}
          {tool.status === "running" ? <p className="tool-pending">正在等待工具返回…</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function NoticeRow({ notice }: { notice: TimelineNotice }) {
  const [open, setOpen] = useState(false);
  const icon: IconName =
    notice.kind === "compaction"
      ? "archive"
      : notice.kind === "error" || notice.kind === "max_steps"
        ? "alert"
        : "sparkles";

  return (
    <div className={`trace-notice is-${notice.kind}`}>
      <Icon name={icon} size={14} />
      <div className="trace-notice-body">
        <span>{notice.text}</span>
        {notice.detail ? (
          <button type="button" className="link-button" onClick={() => setOpen((value) => !value)}>
            {open ? "收起摘要" : "查看摘要"}
          </button>
        ) : null}
        {open && notice.detail ? <pre className="trace-notice-detail">{notice.detail}</pre> : null}
      </div>
    </div>
  );
}

export function ExecutionTrace({ turn, latest, now }: ExecutionTraceProps) {
  const [manual, setManual] = useState<boolean | null>(null);
  const running = turn.status === "running";
  const open = manual ?? (running || latest);

  const steps = turn.steps;
  const toolCount = steps.reduce((total, step) => total + step.tools.length, 0);
  const last = steps[steps.length - 1];
  const thinkingOnly = running && (!last || (last.tools.length === 0 && !last.thinking));
  const currentStep = last?.index ?? 1;
  const elapsed = formatDuration((turn.finishedAt ?? now) - turn.startedAt);

  if (steps.length === 0 && !running && turn.notices.length === 0) return null;

  let headline: string;
  switch (turn.status) {
    case "running":
      headline = thinkingOnly ? "正在思考" : "正在执行任务";
      break;
    case "error":
      headline = "执行失败";
      break;
    case "aborted":
      headline = "已中断本次执行";
      break;
    default:
      headline = steps.length > 0 ? `已执行 ${steps.length} 步` : "已完成";
  }

  const subline =
    turn.status === "running"
      ? thinkingOnly
        ? `已用时 ${elapsed}`
        : `第 ${currentStep} 步 · 已用时 ${elapsed}`
      : `用时 ${elapsed}${toolCount > 0 ? ` · ${toolCount} 次工具调用` : ""}`;

  return (
    <section className={`trace trace-${turn.status}`}>
      <button
        type="button"
        className="trace-head"
        onClick={() => setManual(!open)}
        aria-expanded={open}
      >
        <span className={`trace-badge is-${turn.status}`}>
          {running ? <span className="mini-spinner is-light" /> : <Icon name={turn.status === "done" ? "sparkles" : "alert"} size={15} />}
        </span>
        <span className="trace-heading">
          <strong>{headline}</strong>
          <span>{subline}</span>
        </span>
        <Icon name="chevron" size={16} className={`chevron${open ? " is-open" : ""}`} />
      </button>

      {open ? (
        <div className="trace-body">
          {steps.map((step) => (
            <div className="trace-step" key={`${turn.id}-s${step.index}`}>
              {steps.length > 1 ? <span className="trace-step-label">第 {step.index} 步</span> : null}
              {step.thinking ? (
                <div className="trace-thought">
                  <span className="trace-thought-label">
                    <Icon name="sparkles" size={13} /> 思考
                  </span>
                  <Markdown text={step.thinking} />
                </div>
              ) : null}
              {step.tools.length > 0 ? (
                <div className="tool-list">
                  {step.tools.map((tool) => (
                    <ToolRow key={tool.id} tool={tool} />
                  ))}
                </div>
              ) : null}
              {running && step === last && step.tools.length === 0 && !step.thinking ? (
                <p className="trace-waiting">
                  <span className="mini-spinner" /> 正在等待模型响应…
                </p>
              ) : null}
            </div>
          ))}

          {running && steps.length === 0 ? (
            <p className="trace-waiting">
              <span className="mini-spinner" /> 正在等待模型响应…
            </p>
          ) : null}

          {turn.notices.map((notice, index) => (
            <NoticeRow key={`${turn.id}-n${index}`} notice={notice} />
          ))}
        </div>
      ) : null}
    </section>
  );
}
