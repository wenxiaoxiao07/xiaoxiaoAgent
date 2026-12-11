import { useEffect, useRef, useState } from "react";
import type { ApprovalRequest } from "../types";
import { Icon, type IconName } from "./Icon";

interface ApprovalDialogProps {
  approval: ApprovalRequest;
  note: string;
  onNoteChange: (value: string) => void;
  onRespond: (answer: "y" | "n" | "a") => void;
}

const TOOL_META: Record<string, { title: string; icon: IconName; hint: string }> = {
  read_file: { title: "读取文件", icon: "file", hint: "读取工作区中的文件内容" },
  write_file: { title: "写入文件", icon: "pencil", hint: "创建或覆盖工作区中的文件" },
  run_shell: { title: "执行命令", icon: "terminal", hint: "在本机执行一条 Shell 命令" },
  load_skill: { title: "加载技能", icon: "book", hint: "读取技能说明" },
  delegate_task: {
    title: "派发子智能体",
    icon: "sparkles",
    hint: "把独立子任务交给子智能体执行；子任务只拿回结构化结论",
  },
};

export function ApprovalDialog({ approval, note, onNoteChange, onRespond }: ApprovalDialogProps) {
  const deadline = useRef(Date.now() + approval.timeoutMs);
  const [remaining, setRemaining] = useState(approval.timeoutMs);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setRemaining(Math.max(0, deadline.current - Date.now()));
    }, 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (event.key === "Escape") {
        event.preventDefault();
        onRespond("n");
        return;
      }
      if (
        target instanceof HTMLElement &&
        target.closest("button, input, textarea, select, a")
      ) {
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        onRespond("y");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onRespond]);

  const meta = TOOL_META[approval.name] ?? {
    title: approval.name,
    icon: "wrench" as IconName,
    hint: "调用工具",
  };
  const isMcp = approval.meta?.source === "mcp";
  const agent = approval.meta?.agent;
  const title = isMcp ? (approval.meta?.tool ?? approval.name) : meta.title;
  const hint =
    agent && agent.role !== "main"
      ? `${agent.role === "explore" ? "探索子智能体" : "执行子智能体"}「${agent.goal ?? agent.id}」发起的工具调用，确认只对这一次子任务有效`
      : isMcp
        ? `来自 MCP Server「${approval.meta?.server ?? "unknown"}」的工具调用`
        : meta.hint;
  const args = approval.args ?? {};
  const path = typeof args.path === "string" ? args.path : "";
  const command = typeof args.command === "string" ? args.command : "";
  const content = typeof args.content === "string" ? args.content : "";
  const skillName = typeof args.name === "string" ? args.name : "";
  const isDelegate = approval.name === "delegate_task";
  const delegateReason = isDelegate && typeof args.reason === "string" ? args.reason : "";
  const delegateTasks =
    isDelegate && Array.isArray(args.tasks)
      ? args.tasks.filter(
          (task): task is Record<string, unknown> =>
            Boolean(task) && typeof task === "object" && !Array.isArray(task),
        )
      : [];
  const otherArgs = Object.keys(args).length > 0;

  const seconds = Math.ceil(remaining / 1000);
  const progress = Math.max(0, Math.min(100, (remaining / approval.timeoutMs) * 100));

  return (
    <div className="approval-backdrop" role="presentation">
      <div className="approval-dialog" role="dialog" aria-modal="true" aria-labelledby="approval-title">
        <div className="approval-head">
          <span className="approval-icon">
            <Icon name="shield" size={18} />
          </span>
          <div className="approval-titles">
            <h2 id="approval-title">需要你的确认</h2>
            <p>{hint}</p>
          </div>
          <span className={`approval-timer${remaining <= 10_000 ? " is-urgent" : ""}`}>
            <Icon name="clock" size={13} />
            {remaining > 0 ? `${seconds}s` : "已超时"}
          </span>
        </div>

        <div className="approval-tool">
          <div className="approval-tool-head">
            <Icon name={meta.icon} size={15} />
            {isMcp ? <span className="approval-source">MCP</span> : null}
            {agent && agent.role !== "main" ? (
              <span className={`approval-agent is-${agent.role}`}>
                {agent.role === "explore" ? "EXPLORE" : "WORKER"}
              </span>
            ) : null}
            <strong>{title}</strong>
            {isMcp && approval.meta?.server ? <code>{approval.meta.server}</code> : null}
            {path ? <code>{path}</code> : null}
            {skillName ? <code>{skillName}</code> : null}
          </div>
          {command ? <pre className="approval-code">{command}</pre> : null}
          {content ? <pre className="approval-code approval-content">{content}</pre> : null}
          {isDelegate ? (
            <div className="approval-delegate">
              {delegateReason ? <p className="approval-delegate-reason">{delegateReason}</p> : null}
              {delegateTasks.map((task, index) => (
                <div className="approval-delegate-row" key={`${String(task.id ?? index)}`}>
                  <span className="delegate-type">{task.type === "worker" ? "worker" : "explore"}</span>
                  <div>
                    <strong>{typeof task.goal === "string" ? task.goal : "未命名子任务"}</strong>
                    {typeof task.scope === "string" || Array.isArray(task.scope) ? (
                      <small>范围：{Array.isArray(task.scope) ? task.scope.join("、") : String(task.scope)}</small>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {!isDelegate && !command && !content && otherArgs ? (
            <pre className="approval-code">{JSON.stringify(args, null, 2)}</pre>
          ) : null}
        </div>

        <label className="approval-note">
          <span>补充说明（可选）</span>
          <textarea
            value={note}
            onChange={(event) => onNoteChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                onRespond("y");
              }
            }}
            rows={2}
            placeholder="告诉智能体为什么允许或拒绝，或给出替代做法…"
          />
        </label>

        <div className="approval-progress" aria-hidden="true">
          <span style={{ width: `${progress}%` }} />
        </div>

        <div className="approval-actions">
          <button type="button" className="btn btn-ghost" onClick={() => onRespond("n")}>
            拒绝
          </button>
          {approval.rememberable ? (
            <button type="button" className="btn btn-soft" onClick={() => onRespond("a")}>
              本会话内允许
            </button>
          ) : null}
          <button type="button" className="btn btn-primary" onClick={() => onRespond("y")} autoFocus>
            允许一次
          </button>
        </div>
      </div>
    </div>
  );
}
