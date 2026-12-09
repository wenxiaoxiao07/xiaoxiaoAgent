import type { ConnectionStatus, McpSnapshot, McpServerStatus, SessionSummary } from "../types";
import { groupSessions } from "../lib/sessions";
import { Icon } from "./Icon";

interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  runningSessionId: string | null;
  status: ConnectionStatus;
  mcp: McpSnapshot | null;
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

const MCP_STATE_TEXT: Record<McpServerStatus["state"], string> = {
  disabled: "已禁用",
  connecting: "连接中",
  ready: "已连接",
  error: "连接失败",
  closed: "已关闭",
};

function McpCard({ mcp }: { mcp: McpSnapshot }) {
  const ready = mcp.servers.filter((server) => server.state === "ready").length;
  const hasError = Boolean(mcp.configError) || mcp.servers.some((server) => server.state === "error");

  return (
    <details className="mcp-card" open={hasError || undefined}>
      <summary className="mcp-card-head" title={mcp.configPath || "MCP 配置"}>
        <Icon name="wrench" size={13} />
        <span className="mcp-card-title">MCP</span>
        <span className={`mcp-card-count${hasError ? " is-error" : ""}`}>
          {mcp.configError ? "配置错误" : `${ready}/${mcp.servers.length}`}
        </span>
        <Icon name="chevron" size={13} className="mcp-card-chevron" />
      </summary>
      <div className="mcp-card-body">
        {mcp.configError ? (
          <p className="mcp-card-error" title={mcp.configError}>
            {mcp.configError}
          </p>
        ) : null}
        {mcp.servers.map((server) => (
          <div className="mcp-server" key={server.name} title={server.error ?? server.name}>
            <span className={`mcp-dot state-${server.state}`} aria-hidden="true" />
            <span className="mcp-server-name">{server.name}</span>
            <span className="mcp-server-meta">
              {server.state === "ready" ? `${server.toolCount} 个工具` : MCP_STATE_TEXT[server.state]}
            </span>
          </div>
        ))}
        {mcp.warnings.map((warning) => (
          <p className="mcp-card-warning" key={warning}>
            {warning}
          </p>
        ))}
        <p className="mcp-card-path" title={mcp.configPath}>
          {mcp.configPath || "未找到 MCP 配置文件"}
        </p>
      </div>
    </details>
  );
}

export function Sidebar({
  sessions,
  activeId,
  runningSessionId,
  status,
  mcp,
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

      {mcp && (mcp.servers.length > 0 || mcp.configError) ? (
        <McpCard mcp={mcp} />
      ) : null}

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
