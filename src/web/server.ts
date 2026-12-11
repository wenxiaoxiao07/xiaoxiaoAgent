import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { isSummaryMessage } from "../context/messages.js";
import type { ChatMessage } from "../context/types.js";
import type { Ask } from "../permissions.js";
import {
  defaultSessionsRoot,
  listSessions,
  readEventsFile,
  replaySession,
} from "../session/index.js";
import { McpManager } from "../mcp/manager.js";
import { ApprovalBroker } from "./approvals.js";
import { RunManager } from "./run-manager.js";
import type { RunMode } from "./run-manager.js";
import { buildTimeline } from "./timeline.js";
import { attachWebSocket, type WsConnection } from "./ws.js";

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const PORT = Number(process.env.NAMI_WEB_PORT ?? 5174) || 5174;
const HOST = process.env.NAMI_WEB_HOST ?? "127.0.0.1";
const DIST_DIR = resolve(process.cwd(), "web", "dist");
const sessionsRoot = defaultSessionsRoot(process.cwd());
const clients = new Set<WsConnection>();

const mcp = new McpManager({ onChange: () => broadcastMcp() });
await mcp.start();
const runs = new RunManager(sessionsRoot, mcp);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

function contentText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  }
  return "";
}

function summarizeSessions(): SessionSummary[] {
  return listSessions(sessionsRoot)
    // 先按文件修改时间取最近的 200 个，避免历史会话很多时逐个重放事件。
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 200)
    .map((session) => {
      const read = readEventsFile(session.path);
      const state = replaySession(read.events, "");
      const firstUser = state.messages.find(
        (message) => message.role === "user" && !isSummaryMessage(message),
      );
      const title = firstUser
        ? contentText(firstUser.content).replace(/\s+/g, " ").slice(0, 60) || "(空会话)"
        : "(空会话)";
      return {
        id: session.sessionId,
        title,
        updatedAt: Math.round(session.mtime),
        messageCount: state.messages.length,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 200);
}

interface UiToolCall {
  id: string;
  name: string;
  args: string;
}

interface UiMessage {
  role: "user" | "assistant" | "tool" | "summary";
  content: string;
  toolCalls?: UiToolCall[];
  toolCallId?: string;
  name?: string;
  args?: string;
}

function toUiMessages(messages: readonly ChatMessage[]): UiMessage[] {
  const calls = new Map<string, { name: string; args: string }>();
  const result: UiMessage[] = [];

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      result.push(
        isSummaryMessage(message)
          ? { role: "summary", content: contentText(message.content) }
          : { role: "user", content: contentText(message.content) },
      );
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls: UiToolCall[] = (message.tool_calls ?? []).map((call) => {
        const info = { name: call.function.name, args: call.function.arguments };
        calls.set(call.id, info);
        return { id: call.id, ...info };
      });
      result.push({
        role: "assistant",
        content: contentText(message.content),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
      continue;
    }
    if (message.role === "tool") {
      const info = calls.get(message.tool_call_id);
      result.push({
        role: "tool",
        content: contentText(message.content),
        toolCallId: message.tool_call_id,
        name: info?.name ?? "tool",
        args: info?.args ?? "",
      });
    }
  }
  return result;
}

function loadSession(
  sessionId: string,
): {
  messages: ChatMessage[];
  pending: unknown[];
  timeline: ReturnType<typeof buildTimeline>;
  plan?: import("../plan/types.js").Plan;
} | null {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const path = join(sessionsRoot, sessionId, "events.jsonl");
  if (!existsSync(path)) return null;
  const read = readEventsFile(path);
  const state = replaySession(read.events, "");
  return {
    messages: state.messages,
    pending: state.pending,
    timeline: buildTimeline(read.events, { live: runs.activeSessionId() === sessionId }),
    ...(state.plan ? { plan: state.plan } : {}),
  };
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(data.length),
  });
  res.end(data);
}

function serveStatic(pathname: string, res: import("node:http").ServerResponse): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end("bad path");
    return;
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const file = resolve(DIST_DIR, relative);
  if (!file.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end("forbidden");
    return;
  }

  let target = file;
  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = join(DIST_DIR, "index.html");
  }
  if (!existsSync(target)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("web/dist 不存在，请先运行 npm run web:build");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[extname(target).toLowerCase()] ?? "application/octet-stream" });
  res.end(readFileSync(target));
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (url.pathname === "/api/health") {
    json(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/api/sessions") {
    json(res, 200, { sessions: summarizeSessions() });
    return;
  }
  if (url.pathname === "/api/mcp") {
    // 只返回状态与工具数，不返回 env / headers，避免把 Token 暴露给浏览器。
    json(res, 200, mcpSnapshot());
    return;
  }
  if (url.pathname.startsWith("/api/sessions/")) {
    const sessionId = url.pathname.slice("/api/sessions/".length);
    const session = loadSession(sessionId);
    if (!session) {
      json(res, 404, { error: "session not found" });
      return;
    }
    json(res, 200, {
      sessionId,
      messages: toUiMessages(session.messages),
      timeline: session.timeline,
      pending: session.pending,
      ...(session.plan ? { plan: session.plan } : {}),
    });
    return;
  }

  serveStatic(url.pathname, res);
});

function mcpSnapshot(): {
  configPath: string;
  configError?: string;
  warnings: string[];
  servers: Array<{
    name: string;
    state: string;
    transport: string;
    toolCount: number;
    error?: string;
  }>;
} {
  const diagnostics = mcp.getDiagnostics();
  return {
    configPath: diagnostics.configPath,
    warnings: diagnostics.warnings,
    ...(diagnostics.configError ? { configError: diagnostics.configError } : {}),
    servers: diagnostics.servers.map((server) => ({
      name: server.name,
      state: server.state,
      transport: server.transport,
      toolCount: server.toolCount,
      ...(server.error ? { error: server.error } : {}),
    })),
  };
}

function broadcastMcp(): void {
  const message = { type: "mcp_status", mcp: mcpSnapshot() };
  for (const client of clients) client.send(message);
}

function broadcastSessions(): void {
  const sessions = summarizeSessions();
  for (const client of clients) client.send({ type: "sessions", sessions });
}

attachWebSocket(server, "/ws", (connection) => {
  clients.add(connection);
  const broker = new ApprovalBroker((message) => connection.send(message));
  let controller: AbortController | null = null;
  let inflightSession: string | null = null;

  const startRun = (
    requestedId: string | null,
    text: string,
    mode: RunMode,
    hideUserMessage = false,
  ): void => {
    if (controller) {
      connection.send({ type: "error", message: "上一个任务还没结束，请稍候或先中断。" });
      return;
    }
    const abort = new AbortController();
    controller = abort;
    inflightSession = requestedId;

    const ask: Ask = (name, args, meta) =>
      broker.askFor(inflightSession ?? "")(name, args, meta);

    runs
      .run(requestedId, text, {
        ask,
        signal: abort.signal,
        mode,
        hideUserMessage,
        onSession: (sessionId) => {
          inflightSession = sessionId;
          if (!requestedId) {
            connection.send({ type: "session_created", sessionId, requestedId });
          }
        },
        onStarted: (sessionId, userText, hidden) => {
          connection.send({
            type: "run_started",
            sessionId,
            text: userText,
            hidden: Boolean(hidden),
          });
        },
        emit: (event) => {
          connection.send({
            type: "agent_event",
            sessionId: inflightSession,
            event,
          });
        },
      })
      .then((result) => {
        connection.send({
          type: "run_finished",
          sessionId: result.sessionId,
          ok: true,
          reply: result.reply,
          steps: result.steps,
          ...(result.plan ? { plan: result.plan } : {}),
        });
      })
      .catch((error: unknown) => {
        connection.send({
          type: "run_finished",
          sessionId: inflightSession,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        controller = null;
        broadcastSessions();
      });
  };

  connection.onMessage((raw) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      connection.send({ type: "error", message: "消息不是合法 JSON" });
      return;
    }

    switch (message.type) {
      case "list_sessions": {
        connection.send({ type: "sessions", sessions: summarizeSessions() });
        break;
      }
      case "get_mcp_status": {
        connection.send({ type: "mcp_status", mcp: mcpSnapshot() });
        break;
      }
      case "open_session": {
        const sessionId = String(message.sessionId ?? "");
        const session = loadSession(sessionId);
        if (!session) {
          connection.send({ type: "error", message: "会话不存在" });
          break;
        }
        inflightSession = sessionId;
        connection.send({
          type: "session",
          sessionId,
          messages: toUiMessages(session.messages),
          timeline: session.timeline,
          pending: session.pending,
          ...(session.plan ? { plan: session.plan } : {}),
        });
        break;
      }
      case "send_message": {
        const text = String(message.text ?? "").trim();
        if (!text) break;
        const requestedId =
          typeof message.sessionId === "string" && message.sessionId ? message.sessionId : null;
        const mode: RunMode = message.mode === "plan" ? "plan" : "chat";
        startRun(requestedId, text, mode);
        break;
      }
      case "resume_plan": {
        const sessionId = String(message.sessionId ?? "");
        const session = loadSession(sessionId);
        if (!session?.plan) {
          connection.send({ type: "error", message: "会话中没有可继续的计划" });
          break;
        }
        if (session.plan.status !== "approved" && session.plan.status !== "executing") {
          connection.send({ type: "error", message: "计划当前不可继续执行" });
          break;
        }
        startRun(sessionId, "继续执行已批准的计划。", "execute", true);
        break;
      }
      case "plan_decision": {        const sessionId = String(message.sessionId ?? "");
        const planId = String(message.planId ?? "");
        const revision = Number(message.revision ?? 0);
        const decision = message.decision === "approved" ? "approved" : "rejected";
        if (!sessionId || !planId || !Number.isInteger(revision)) {
          connection.send({ type: "error", message: "计划审批参数不完整" });
          break;
        }
        if (controller) {
          connection.send({ type: "error", message: "任务执行中，暂时不能审批计划。" });
          break;
        }
        const result = runs.decidePlan(
          sessionId,
          planId,
          revision,
          decision,
          typeof message.reason === "string" ? message.reason : undefined,
        );
        connection.send({
          type: "plan_decision_result",
          sessionId,
          ok: result.ok,
          ...(result.plan ? { plan: result.plan } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
        if (result.ok && decision === "approved") {
          startRun(sessionId, "执行已批准的计划。", "execute", true);
        } else if (result.ok) {
          broadcastSessions();
        }
        break;
      }
      case "approval": {
        const requestId = String(message.requestId ?? "");
        const answer = message.answer === "y" || message.answer === "a" ? message.answer : "n";
        broker.respond(
          requestId,
          answer,
          typeof message.note === "string" ? message.note : undefined,
        );
        break;
      }
      case "abort": {
        controller?.abort();
        break;
      }
      default:
        connection.send({ type: "error", message: `未知消息类型：${String(message.type)}` });
        break;
    }
  });

  connection.onClose(() => {
    clients.delete(connection);
    controller?.abort();
    broker.cancelAll("WebSocket 连接已断开");
  });

  connection.send({ type: "hello", sessions: summarizeSessions(), mcp: mcpSnapshot() });
});

server.listen(PORT, HOST, () => {
  console.log(`[web] http://${HOST}:${PORT}`);
  console.log("[web] 前端开发模式：cd web && npm run dev（默认代理到 5174）");
  console.log("[web] 生产模式：npm run web:build 后直接访问上面的地址");
  const diagnostics = mcp.getDiagnostics();
  if (diagnostics.configError) console.error(`[mcp] ${diagnostics.configError}`);
  for (const server of diagnostics.servers) {
    console.log(
      `[mcp] ${server.name}: ${server.state}${server.toolCount ? `（${server.toolCount} 个工具）` : ""}${
        server.error ? ` - ${server.error}` : ""
      }`,
    );
  }
});

async function shutdown(): Promise<void> {
  await mcp.shutdown().catch(() => undefined);
  server.close();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
