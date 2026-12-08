import type { ConnectionStatus, SessionSummary } from "../types";
import { groupSessions } from "../lib/sessions";
import { Icon } from "./Icon";

interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  runningSessionId: string | null;
  status: ConnectionStatus;
  open: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
  onClose: () => void;
}

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  connecting: "正在连接本地服务…",
  online: "本地服务已连接",
  offline: "连接已断开，正在重连",
};

export function Sidebar({
  sessions,
  activeId,
  runningSessionId,
  status,
  open,
  onNew,
  onSelect,
  onClose,
}: SidebarProps) {
  const groups = groupSessions(sessions);

  return (
    <aside className={`sidebar${open ? " is-open" : ""}`} aria-label="会话列表">
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          N
        </span>
        <span className="brand-text">
          <strong>Nami</strong>
          <span>本地智能体</span>
        </span>
        <button type="button" className="icon-button sidebar-close" onClick={onClose} aria-label="收起侧栏">
          <Icon name="close" size={18} />
        </button>
      </div>

      <button type="button" className="new-chat" onClick={onNew}>
        <Icon name="plus" size={17} />
        <span>开启新对话</span>
        <kbd>Ctrl J</kbd>
      </button>

      <nav className="session-scroll">
        {groups.length === 0 ? (
          <p className="session-empty">
            还没有会话记录
            <span>从「开启新对话」开始，或让它帮我读点东西。</span>
          </p>
        ) : (
          groups.map((group) => (
            <section className="session-group" key={group.key}>
              <h2 className="session-group-title">
                {group.label}
                <span>{group.items.length}</span>
              </h2>
              <ul className="session-list">
                {group.items.map((session) => {
                  const active = session.id === activeId;
                  const running = session.id === runningSessionId;
                  return (
                    <li key={session.id}>
                      <button
                        type="button"
                        className={`session-item${active ? " is-active" : ""}`}
                        onClick={() => onSelect(session.id)}
                        title={session.title || "未命名会话"}
                      >
                        <span className="session-title">{session.title || "未命名会话"}</span>
                        <span className="session-meta">
                          {running ? (
                            <>
                              <span className="mini-spinner" /> 执行中
                            </>
                          ) : (
                            `${session.messageCount} 条消息`
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </nav>

      <div className="sidebar-footer">
        <span className={`status-dot status-${status}`} aria-hidden="true" />
        <span className="footer-text">
          <strong>{STATUS_TEXT[status]}</strong>
          <span>数据仅存本机</span>
        </span>
      </div>
    </aside>
  );
}
