import { useEffect, useRef, useState } from "react";
import type {
  AgentEvent,
  ApprovalRequest,
  ConnectionStatus,
  McpSnapshot,
  Plan,
  SessionSummary,
  TimelineTurn,
} from "./types";
import { applyAgentEvent, finishTurn, startTurn } from "./lib/timeline";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { Composer } from "./components/Composer";
import { Icon } from "./components/Icon";
import { PlanCard } from "./components/PlanCard";
import { Sidebar } from "./components/Sidebar";
import { TurnView } from "./components/TurnView";
import { Welcome } from "./components/Welcome";

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asToolMeta(value: unknown): ApprovalRequest["meta"] | undefined {
  const record = asRecord(value);
  if (record.source !== "mcp" && record.source !== "builtin") return undefined;
  return {
    source: record.source,
    server: typeof record.server === "string" ? record.server : undefined,
    tool: typeof record.tool === "string" ? record.tool : undefined,
  };
}

function asPlan(value: unknown): Plan | null {
  const record = asRecord(value);
  if (typeof record.planId !== "string" || !Array.isArray(record.steps)) return null;
  return value as Plan;
}

function asSessions(value: unknown): SessionSummary[] {  if (!Array.isArray(value)) return [];
  return value.filter((item): item is SessionSummary => {
    if (!item || typeof item !== "object") return false;
    const record = item as Record<string, unknown>;
    return (
      typeof record.id === "string" &&
      typeof record.title === "string" &&
      typeof record.updatedAt === "number" &&
      typeof record.messageCount === "number"
    );
  });
}

function asMcp(value: unknown): McpSnapshot | null {
  const record = asRecord(value);
  if (!Array.isArray(record.servers)) return null;
  const states = new Set(["disabled", "connecting", "ready", "error", "closed"]);
  const servers = record.servers
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .filter(
      (item) =>
        typeof item.name === "string" &&
        states.has(String(item.state)) &&
        (item.transport === "stdio" || item.transport === "streamable-http"),
    )
    .map((item) => ({
      name: String(item.name),
      state: String(item.state) as McpSnapshot["servers"][number]["state"],
      transport: item.transport as "stdio" | "streamable-http",
      toolCount: typeof item.toolCount === "number" ? item.toolCount : 0,
      ...(typeof item.error === "string" ? { error: item.error } : {}),
    }));
  return {
    configPath: asString(record.configPath),
    ...(typeof record.configError === "string" ? { configError: record.configError } : {}),
    warnings: Array.isArray(record.warnings)
      ? record.warnings.filter((item): item is string => typeof item === "string")
      : [],
    servers,
  };
}

function asTimeline(value: unknown): TimelineTurn[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is TimelineTurn => {
    if (!item || typeof item !== "object") return false;
    const record = item as Record<string, unknown>;
    return typeof record.id === "string" && Array.isArray(record.steps);
  });
}

function markDisconnected(turn: TimelineTurn): TimelineTurn {
  if (turn.status !== "running") return turn;
  return {
    ...turn,
    status: "aborted",
    finishedAt: Date.now(),
    notices: [
      ...turn.notices,
      { kind: "info", text: "连接已断开，正在尝试重新连接…", at: Date.now() },
    ],
  };
}

function syncUrl(sessionId: string | null): void {
  const url = new URL(window.location.href);
  if (sessionId) url.searchParams.set("session", sessionId);
  else url.searchParams.delete("session");
  window.history.replaceState(null, "", url);
}

export default function App() {
  const initialSession = useRef(new URLSearchParams(window.location.search).get("session"));
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [mcp, setMcp] = useState<McpSnapshot | null>(null);
  const [activeId, setActiveId] = useState<string | null>(initialSession.current);
  const [turns, setTurns] = useState<TimelineTurn[]>([]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planMode, setPlanMode] = useState(false);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [loadingSession, setLoadingSession] = useState(Boolean(initialSession.current));
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [approvalNote, setApprovalNote] = useState("");
  const [banner, setBanner] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [focusSignal, setFocusSignal] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const socketRef = useRef<WebSocket | null>(null);
  const activeIdRef = useRef<string | null>(initialSession.current);
  const runningRef = useRef(false);
  const statusRef = useRef<ConnectionStatus>("connecting");
  const lastSentRef = useRef<string | null>(null);
  const awaitingStartRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const handlerRef = useRef<(raw: string) => void>(() => undefined);
  const newChatRef = useRef<() => void>(() => undefined);

  const applyStatus = (value: ConnectionStatus) => {
    statusRef.current = value;
    setStatus(value);
  };

  const applyRunning = (value: boolean) => {
    runningRef.current = value;
    setRunning(value);
    if (value) setNow(Date.now());
  };

  const applyActive = (id: string | null) => {
    activeIdRef.current = id;
    setActiveId(id);
    syncUrl(id);
    stickToBottomRef.current = true;
  };

  const sendRaw = (payload: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  };

  function handleMessage(raw: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = asString(message.type);
    switch (type) {
      case "hello": {
        applyStatus("online");
        setSessions(asSessions(message.sessions));
        setMcp(asMcp(message.mcp));
        setApproval(null);
        if (activeIdRef.current) {
          setLoadingSession(true);
          sendRaw({ type: "open_session", sessionId: activeIdRef.current });
        } else {
          setLoadingSession(false);
        }
        break;
      }
      case "sessions": {
        setSessions(asSessions(message.sessions));
        break;
      }
      case "mcp_status": {
        setMcp(asMcp(message.mcp));
        break;
      }
      case "session": {
        const sessionId = asString(message.sessionId);
        if (!sessionId) break;
        const timeline = asTimeline(message.timeline);
        applyActive(sessionId);
        setTurns(timeline);
        setPlan(asPlan(message.plan));
        setPlanMode(false);
        setLoadingSession(false);
        setApprovalNote("");
        setBanner(null);
        applyRunning(timeline.some((turn) => turn.status === "running"));
        stickToBottomRef.current = true;
        break;
      }
      case "session_created": {
        const sessionId = asString(message.sessionId);
        if (!sessionId) break;
        applyActive(sessionId);
        setTurns([]);
        setPlan(null);
        setPlanMode(false);
        const text = lastSentRef.current ?? "";
        if (text) {
          setSessions((previous) =>
            previous.some((session) => session.id === sessionId)
              ? previous
              : [
                  {
                    id: sessionId,
                    title: text.slice(0, 60),
                    updatedAt: Date.now(),
                    messageCount: 0,
                  },
                  ...previous,
                ],
          );
        }
        break;
      }
      case "run_started": {
        awaitingStartRef.current = false;
        const sessionId = asString(message.sessionId);
        const text = asString(message.text);
        if (!sessionId || sessionId !== activeIdRef.current) break;
        setBanner(null);
        setTurns((previous) => [...previous, startTurn(text, message.hidden === true)]);
        applyRunning(true);
        break;
      }
      case "agent_event": {
        const sessionId = asString(message.sessionId);
        if (!sessionId || sessionId !== activeIdRef.current) break;
        const event = asRecord(message.event) as unknown as AgentEvent;
        if (!asString(event.type)) break;
        if (event.type === "plan_state") {
          setPlan(event.plan);
          break;
        }
        setTurns((previous) => {
          for (let index = previous.length - 1; index >= 0; index -= 1) {
            if (previous[index]?.status === "running") {
              const next = [...previous];
              next[index] = applyAgentEvent(previous[index] as TimelineTurn, event);
              return next;
            }
          }
          return previous;
        });
        break;
      }
      case "approval_request": {
        const requestId = asString(message.requestId);
        if (!requestId) break;
        setApproval({
          requestId,
          sessionId: asString(message.sessionId),
          name: asString(message.name, "工具调用"),
          args: asRecord(message.args),
          meta: asToolMeta(message.meta),
          rememberable: message.rememberable === true,
          timeoutMs:
            typeof message.timeoutMs === "number" && message.timeoutMs > 0
              ? message.timeoutMs
              : 120_000,
        });
        setApprovalNote("");
        break;
      }
      case "approval_result": {
        const requestId = asString(message.requestId);
        setApproval((previous) =>
          previous && previous.requestId === requestId ? null : previous,
        );
        break;
      }
      case "plan_decision_result": {
        const nextPlan = asPlan(message.plan);
        if (nextPlan) setPlan(nextPlan);
        if (message.ok !== true) {
          setBanner(asString(message.error, "计划审批失败"));
        }
        break;
      }
      case "run_finished": {
        const ok = message.ok === true;
        const error = asString(message.error);
        const sessionId = asString(message.sessionId);
        const finishedPlan = asPlan(message.plan);
        if (finishedPlan) setPlan(finishedPlan);
        setPlanMode(false);
        awaitingStartRef.current = false;
        if (!sessionId || sessionId === activeIdRef.current) {
          setTurns((previous) => {
            for (let index = previous.length - 1; index >= 0; index -= 1) {
              if (previous[index]?.status === "running") {
                const next = [...previous];
                next[index] = finishTurn(previous[index] as TimelineTurn, ok, error);
                return next;
              }
            }
            return previous;
          });
        }
        applyRunning(false);
        setApproval(null);
        setApprovalNote("");
        setLoadingSession(false);
        sendRaw({ type: "list_sessions" });
        break;
      }
      case "error": {
        const text = asString(message.message, "发生未知错误");
        setBanner(text);
        if (text === "会话不存在") {
          applyActive(null);
          setTurns([]);
          setLoadingSession(false);
          applyRunning(false);
        }
        if (awaitingStartRef.current) {
          awaitingStartRef.current = false;
          const lastText = lastSentRef.current;
          if (lastText) setInput((previous) => previous || lastText);
        }
        break;
      }
      default:
        break;
    }
  }

  handlerRef.current = handleMessage;

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let retry = 0;
    let timer: number | undefined;

    const connect = () => {
      if (disposed) return;
      applyStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
      socketRef.current = socket;

      socket.onopen = () => {
        if (socketRef.current !== socket) return;
        retry = 0;
        applyStatus("online");
      };

      socket.onmessage = (event: MessageEvent) => {
        if (socketRef.current !== socket) return;
        if (typeof event.data === "string") handlerRef.current(event.data);
      };

      socket.onclose = () => {
        if (disposed) return;
        if (socketRef.current === socket) socketRef.current = null;
        applyStatus("offline");
        applyRunning(false);
        setLoadingSession(false);
        setApproval(null);
        setTurns((previous) => previous.map(markDisconnected));
        retry += 1;
        timer = window.setTimeout(connect, Math.min(5000, 600 * retry));
      };

      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      socket?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (stickToBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [turns, loadingSession]);

  const activeSession = sessions.find((session) => session.id === activeId) ?? null;
  const title =
    activeSession?.title?.trim() ||
    (turns[0]?.user ? turns[0].user.slice(0, 36) : "新对话");

  useEffect(() => {
    document.title = activeId ? `${title} · Nami` : "Nami · 本地智能体";
  }, [activeId, title]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "j") {
        event.preventDefault();
        newChatRef.current();
        return;
      }
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const selectSession = (id: string) => {
    setSidebarOpen(false);
    if (runningRef.current) {
      setBanner("任务正在执行，请先停止或等待完成后再切换会话。");
      return;
    }
    if (socketRef.current?.readyState !== WebSocket.OPEN) {
      setBanner("本地服务尚未连接，稍后再试。");
      return;
    }
    if (id === activeIdRef.current) return;
    applyActive(id);
    stickToBottomRef.current = true;
    setTurns([]);
    setPlan(null);
    setPlanMode(false);
    setLoadingSession(true);
    setApproval(null);
    setBanner(null);
    sendRaw({ type: "open_session", sessionId: id });
  };

  const newChat = () => {
    setSidebarOpen(false);
    if (runningRef.current) {
      setBanner("任务正在执行，请先停止或等待完成后再新建对话。");
      return;
    }
    applyActive(null);
    setTurns([]);
    setPlan(null);
    setPlanMode(false);
    setInput("");
    setApproval(null);
    setApprovalNote("");
    setBanner(null);
    setLoadingSession(false);
    setFocusSignal((value) => value + 1);
  };

  newChatRef.current = newChat;

  const sendMessage = () => {
    const text = input.trim();
    if (!text || runningRef.current || statusRef.current !== "online") return;
    lastSentRef.current = text;
    awaitingStartRef.current = true;
    setInput("");
    stickToBottomRef.current = true;
    sendRaw({
      type: "send_message",
      sessionId: activeIdRef.current ?? undefined,
      text,
      mode: planMode ? "plan" : "chat",
    });
  };

  const decidePlan = (decision: "approved" | "rejected") => {
    if (!plan || runningRef.current) return;
    setBanner(null);
    sendRaw({
      type: "plan_decision",
      sessionId: activeIdRef.current,
      planId: plan.planId,
      revision: plan.revision,
      decision,
      ...(decision === "rejected" ? { reason: "用户驳回了计划" } : {}),
    });
  };

  const resumePlan = () => {
    if (!plan || runningRef.current || !activeIdRef.current) return;
    setBanner(null);
    sendRaw({ type: "resume_plan", sessionId: activeIdRef.current });
  };

  const abortRun = () => {
    sendRaw({ type: "abort" });
  };

  const respondApproval = (answer: "y" | "n" | "a") => {
    if (!approval) return;
    sendRaw({
      type: "approval",
      requestId: approval.requestId,
      answer,
      note: approvalNote.trim() || undefined,
    });
    setApproval(null);
    setApprovalNote("");
  };

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    stickToBottomRef.current =
      element.scrollHeight - element.scrollTop - element.clientHeight < 140;
  };

  const latestId = turns[turns.length - 1]?.id ?? null;

  return (
    <div className="app-shell">
      <Sidebar
        sessions={sessions}
        activeId={activeId}
        runningSessionId={running ? activeId : null}
        status={status}
        mcp={mcp}
        open={sidebarOpen}
        onNew={newChat}
        onSelect={selectSession}
        onClose={() => setSidebarOpen(false)}
      />

      {sidebarOpen ? (
        <div className="sidebar-backdrop" role="presentation" onClick={() => setSidebarOpen(false)} />
      ) : null}

      <main className="chat">
        <header className="chat-header">
          <button
            type="button"
            className="icon-button only-mobile"
            onClick={() => setSidebarOpen(true)}
            aria-label="打开会话列表"
          >
            <Icon name="menu" size={19} />
          </button>
          <div className="chat-heading">
            <h1>{title}</h1>
            <p>
              {running
                ? "智能体正在执行任务…"
                : activeId
                  ? `${turns.length} 轮对话 · 本地会话`
                  : "开始一段新的对话"}
            </p>
          </div>
          <div className="chat-header-actions">
            {status !== "online" ? (
              <span className={`conn-pill is-${status}`}>
                <span className="status-dot" />
                {status === "connecting" ? "连接中" : "已断开"}
              </span>
            ) : null}
            <button
              type="button"
              className="icon-button"
              onClick={newChat}
              title="开启新对话（Ctrl+J）"
              aria-label="开启新对话"
            >
              <Icon name="plus" size={18} />
            </button>
          </div>
        </header>

        {banner ? (
          <div className="banner" role="alert">
            <Icon name="alert" size={15} />
            <span>{banner}</span>
            <button type="button" className="banner-close" onClick={() => setBanner(null)} aria-label="关闭提示">
              <Icon name="x" size={14} />
            </button>
          </div>
        ) : null}

        <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
          <div className="chat-inner">
            {loadingSession ? (
              <div className="session-loading">
                <span className="mini-spinner" />
                正在载入会话…
              </div>
            ) : turns.length === 0 ? (
              <Welcome
                onPick={(text) => {
                  setInput(text);
                  setFocusSignal((value) => value + 1);
                }}
              />
            ) : (
              turns.map((turn) => (
                <TurnView
                  key={turn.id}
                  turn={turn}
                  latest={turn.id === latestId}
                  now={now}
                />
              ))
            )}
            {plan ? (
              <PlanCard
                plan={plan}
                running={running}
                onApprove={() => decidePlan("approved")}
                onReject={() => decidePlan("rejected")}
                onResume={resumePlan}
              />
            ) : null}
          </div>
        </div>

        <div className="composer-wrap">
          <Composer
            value={input}
            running={running}
            disabled={status !== "online"}
            planMode={planMode}
            planLocked={
              plan !== null &&
              (plan.status === "submitted" ||
                plan.status === "approved" ||
                plan.status === "executing")
            }
            focusSignal={focusSignal}
            placeholder={
              status === "online"
                ? "给 Nami 发送消息…"
                : "正在连接本地服务…"
            }
            onChange={setInput}
            onSend={sendMessage}
            onAbort={abortRun}
            onTogglePlan={() => setPlanMode((value) => !value)}
          />
        </div>
      </main>

      {approval ? (
        <ApprovalDialog
          key={approval.requestId}
          approval={approval}
          note={approvalNote}
          onNoteChange={setApprovalNote}
          onRespond={respondApproval}
        />
      ) : null}
    </div>
  );
}
