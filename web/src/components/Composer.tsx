import { useEffect, useRef, type KeyboardEvent } from "react";
import { Icon } from "./Icon";

interface ComposerProps {
  value: string;
  running: boolean;
  disabled: boolean;
  focusSignal?: number;
  placeholder?: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onAbort: () => void;
}

const MAX_HEIGHT = 208;

export function Composer({
  value,
  running,
  disabled,
  focusSignal = 0,
  placeholder,
  onChange,
  onSend,
  onAbort,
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
        <textarea
          ref={textareaRef}
          value={value}
          rows={1}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder ?? "给 Nami 发送消息…"}
          disabled={disabled}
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
            disabled={!canSend}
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
