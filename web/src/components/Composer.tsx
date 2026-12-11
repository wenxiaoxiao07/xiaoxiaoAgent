import { useEffect, useRef, type KeyboardEvent } from "react";
import { Icon } from "./Icon";

interface ComposerProps {
  value: string;
  running: boolean;
  disabled: boolean;
  planMode?: boolean;
  planLocked?: boolean;
  focusSignal?: number;
  placeholder?: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onAbort: () => void;
  onTogglePlan?: () => void;
}

const MAX_HEIGHT = 208;

export function Composer({
  value,
  running,
  disabled,
  planMode = false,
  planLocked = false,
  focusSignal = 0,
  placeholder,
  onChange,
  onSend,
  onAbort,
  onTogglePlan,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const canSend = !disabled && !running && value.trim().length > 0;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, MAX_HEIGHT)}px`;
  }, [value]);

  useEffect(() => {
    if (!running) textareaRef.current?.focus();
  }, [running, focusSignal]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (canSend) onSend();
  };

  return (
    <div className="composer">
      <div className={`composer-box${running ? " is-running" : ""}${disabled ? " is-disabled" : ""}`}>
        <div className="composer-tools">
          <button
            type="button"
            className={`plan-toggle${planMode ? " is-on" : ""}`}
            onClick={onTogglePlan}
            disabled={disabled || running || planLocked}
            aria-pressed={planMode}
            title={planMode ? "关闭规划模式" : "开启规划模式：只读调查并生成计划"}
          >
            <Icon name="list" size={13} />
            规划
          </button>
          {planMode ? <span className="plan-mode-hint">只读调查 · 提交后需确认</span> : null}
        </div>
        <textarea
          ref={textareaRef}
          value={value}
          rows={1}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            planLocked ? "请先在上方批准或驳回计划…" : placeholder ?? "给 Nami 发送消息…"
          }
          disabled={disabled || planLocked}
          aria-label="消息输入框"
        />
        {running ? (
          <button type="button" className="send-button is-stop" onClick={onAbort} aria-label="停止执行" title="停止执行">
            <Icon name="stop" size={16} />
          </button>
        ) : (
          <button
            type="button"
            className="send-button"
            onClick={onSend}
            disabled={!canSend || planLocked}
            aria-label="发送消息"
            title="发送 (Enter)"
          >
            <Icon name="arrow-up" size={18} />
          </button>
        )}
      </div>
      <div className="composer-hint">
        <span>
          Enter 发送 · Shift + Enter 换行
          {running ? " · 正在执行，可随时停止" : ""}
        </span>
        <span>智能体可读写工作区文件，执行命令前会请求你的确认</span>
      </div>
    </div>
  );
}
