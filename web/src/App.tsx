import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEvent, ApprovalRequest, ServerMessage, SessionSummary, UiMessage } from "./types";

const WS_URL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

function tailId(sessionId: string): string {
  return sessionId.split("-").slice(-1)[0] ?? sessionId;
}

export default function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [items, setItems] = useState<UiMessage[]>([]);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("连接中…");
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [note, setNote] = useState("");
  const [input, setInput] = useState("");

  const wsRef = useRef<WebSocket | null>(null);
  const activeRef = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  activeRef.current = activeId;

  const append = useCallback((item: UiMessage) => {
    setItems((previous) => [...previous, item]);
  }, []);

  const handleMessage = useCallback(
    (message: ServerMessage) => {
      switch (message.type) {
        case "hello":
        case "sessions":
          setSessions((message.sessions as SessionSummary[]) ?? []);
          break;
        case "session": {
          const sessionId = String(message.sessionId ?? "");
          setActiveId(sessionId);
          activeRef.current = sessionId;
          setItems((message.messages as UiMessage[]) ?? []);
          setRunning(false);
          setApproval(null);
          break;
        }
        case "session_created": {
          const sessionId = String(message.sessionId ?? "");
          setActiveId(sessionId);
          activeRef.current = sessionId;
          break;
        }
        case "run_started": {
          const text = String(message.text ?? "");
          if (text) append({ role: "user", content: text });
          setRunning(true);
          setApproval(null);
          break;
        }
        case "agent_event": {
          const event = message.event as AgentEvent;
          if (event.type === "assistant") {
            append({
              role: "assistant",
              content: event.content ?? "",
              toolCalls: (event.toolCalls ?? []).map((call) => ({
                id: call.id,
                name: call.name,
                args: "",
              })),
            });
          } else if (event.type === "tool_result") {
            append({
              role: "tool",
              content: event.result,
              toolCallId: event.toolCallId,
              name: event.name,
            });
          } else if (event.type === "compaction") {
            append({
              role: "notice",
              content: `上下文已压缩：${event.tokensBefore} → ${event.tokensAfter} tokens`,
            });
          } else if (event.type === "done" || event.type === "max_steps") {
            setRunning(false);
          }
          break;
        }
        case "run_finished": {
          setRunning(false);
          if (!message.ok) {
            append({ role: "error", content: `运行失败：${String(message.error ?? "未知错误")}` });
          }
          wsRef.current?.send(JSON.stringify({ type: "list_sessions" }));
          break;
        }
        case "approval_request": {
          setApproval({
            requestId: String(message.requestId),
            sessionId: String(message.sessionId ?? ""),
            name: String(message.name ?? ""),
            args: (message.args as Record<string, unknown>) ?? {},
            rememberable: Boolean(message.rememberable),
            timeoutMs: Number(message.timeoutMs ?? 120000),
          });
          setNote("");
          break;
        }
        case "approval_result": {
          setApproval((previous) =>
            previous && previous.requestId === message.requestId ? null : previous,
          );
          if (!message.allowed && message.reason) {
            append({ role: "notice", content: `已拒绝：${String(message.reason)}` });
          }
          break;
        }
        case "error": {
          append({ role: "error", content: String(message.message ?? "未知错误") });
          break;
        }
        default:
          break;
      }
    },
    [append],
  );

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;

    const connect = () => {
      const socket = new WebSocket(WS_URL);
      wsRef.current = socket;
      setStatus("连接中…");
      socket.onopen = () => setStatus("已连接");
      socket.onmessage = (event) => {
        try {
          handleMessage(JSON.parse(event.data as string) as ServerMessage);
        } catch {
          append({ role: "error", content: "服务端返回了无法解析的消息" });
        }
      };
      socket.onclose = () => {
        if (disposed) return;
        setStatus("连接断开，重连中…");
        setRunning(false);
        timer = window.setTimeout(connect, 1500);
      };
      socket.onerror = () => setStatus("连接错误");
    };

    connect();
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [append, handleMessage]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [items.length, running]);

  const callIndex = useMemo(() => {
    const map = new Map<string, { name: string; args: string }>();
    for (const item of items) {
      for (const call of item.toolCalls ?? []) map.set(call.id, call);
    }
    return map;
  }, [items]);

  const send = () => {
    const text = input.trim();
    const socket = wsRef.current;
    if (!text || running || !socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      JSON.stringify({ type: "send_message", sessionId: activeRef.current, text }),
    );
    setInput("");
  };

  const newChat = () => {
    setActiveId(null);
    activeRef.current = null;
    setItems([]);
    setApproval(null);
    setRunning(false);
  };

  const openSession = (sessionId: string) => {
    if (running) return;
    wsRef.current?.send(JSON.stringify({ type: "open_session", sessionId }));
  };

  const respondApproval = (answer: "y" | "n" | "a") => {
    if (!approval) return;
    wsRef.current?.send(
      JSON.stringify({
        type: "approval",
        requestId: approval.requestId,
        answer,
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    );
    setApproval(null);
    setNote("");
  };

  const abort = () => {
    wsRef.current?.send(JSON.stringify({ type: "abort" }));
  };

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">N</span>
          <div>
            <div className="brand-name">Nami Agent</div>
            <div className="brand-sub">local · deepseek</div>
          </div>
        </div>

        <button className="new-chat" onClick={newChat} disabled={running}>
          + 新会话
        </button>

        <div className="session-list">
          {sessions.length === 0 && <div className="empty">还没有会话</div>}
          {sessions.map((session) => (
            <button
              key={session.id}
              className={`session-item ${activeId === session.id ? "active" : ""}`}
              onClick={() => openSession(session.id)}
              disabled={running}
              title={session.id}
            >
              <span className="session-title">{session.title || "(空会话)"}</span>
              <span className="session-meta">
                {new Date(session.updatedAt).toLocaleString()} · {session.messageCount} 条
              </span>
            </button>
          ))}
        </div>

        <div className="status">
          <span className={`dot ${status === "已连接" ? "ok" : "bad"}`} />
          {status}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <div className="topbar-title">
              {activeId ? `会话 ${tailId(activeId)}` : "新会话"}
            </div>
            <div className="topbar-sub">{running ? "Agent 正在执行…" : "就绪"}</div>
          </div>
          {running && (
            <button className="danger" onClick={abort}>
              中断
            </button>
          )}
        </header>

        <div className="messages">
          {items.length === 0 && (
            <div className="welcome">
              <h1>让 Agent 动手，而不只是聊天</h1>
              <p>读取文件、写代码、跑命令；危险操作会先弹窗确认。</p>
              <code>试试：读取 package.json，告诉我有哪些脚本</code>
            </div>
          )}

          {items.map((item, index) => {
            if (item.role === "tool") {
              const call = item.toolCallId ? callIndex.get(item.toolCallId) : undefined;
              return (
                <div className="tool-card" key={`${index}-tool`}>
                  <div className="tool-head">
                    <span className="tool-name">{item.name ?? call?.name ?? "tool"}</span>
                    <span className="tool-badge">工具结果</span>
                  </div>
                  <pre className="tool-result">{item.content}</pre>
                </div>
              );
            }
            if (item.role === "summary") {
              return (
                <div className="summary-card" key={`${index}-summary`}>
                  <div className="summary-head">此前对话摘要</div>
                  <pre>{item.content}</pre>
                </div>
              );
            }
            if (item.role === "notice" || item.role === "error") {
              return (
                <div className={`notice ${item.role}`} key={`${index}-notice`}>
                  {item.content}
                </div>
              );
            }
            return (
              <div className={`bubble-row ${item.role}`} key={`${index}-${item.role}`}>
                <div className={`bubble ${item.role}`}>
                  {item.content && <div className="bubble-text">{item.content}</div>}
                  {(item.toolCalls ?? []).length > 0 && (
                    <div className="call-chips">
                      {(item.toolCalls ?? []).map((call) => (
                        <span className="call-chip" key={call.id}>
                          {call.name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>

        <div className="composer">
          <textarea
            value={input}
            placeholder={running ? "等待当前任务结束…" : "给 Agent 一个任务（Enter 发送，Shift+Enter 换行）"}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send();
              }
            }}
            disabled={running}
            rows={2}
          />
          <button onClick={send} disabled={running || !input.trim()}>
            发送
          </button>
        </div>
      </main>

      {approval && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-head">
              <h2>需要确认</h2>
              <span className="modal-timeout">{Math.round(approval.timeoutMs / 1000)} 秒内有效</span>
            </div>
            <div className="modal-tool">{approval.name}</div>
            <pre className="modal-args">{JSON.stringify(approval.args, null, 2)}</pre>

            <input
              className="modal-note"
              value={note}
              placeholder="拒绝原因（可选，例如：先列出来给我看）"
              onChange={(event) => setNote(event.target.value)}
            />

            <div className="modal-actions">
              <button className="primary" onClick={() => respondApproval("y")}>
                允许本次
              </button>
              {approval.rememberable && (
                <button onClick={() => respondApproval("a")}>本会话一直允许</button>
              )}
              <button className="danger" onClick={() => respondApproval("n")}>
                拒绝
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
