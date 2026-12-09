import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ResolvedMcpServer } from "./config.js";
import { WORKSPACE } from "../permissions.js";
import { StdioTransport } from "./transport.js";
import { HttpTransport } from "./http-transport.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface JsonLineTransport {
  readonly isClosed: boolean;
  send(line: string): void;
  close(): Promise<void>;
}

export interface McpConnectionOptions {
  server: ResolvedMcpServer;
  onToolsChanged?: () => void;
  onClosed?: (reason: string) => void;
  onLog?: (level: string, message: string) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpRpcError";
    this.code = code;
    this.data = data;
  }
}

/** 单个 MCP Server 的 JSON-RPC 会话。 */
export class McpConnection {
  private readonly server: ResolvedMcpServer;
  private readonly transport: JsonLineTransport;
  private readonly options: McpConnectionOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private closeReason = "";

  constructor(options: McpConnectionOptions, transport?: JsonLineTransport) {
    this.options = options;
    this.server = options.server;
    this.transport =
      transport ??
      (options.server.type === "streamable-http"
        ? new HttpTransport({
            url: options.server.url ?? "",
            headers: options.server.headers,
            onLine: (line) => this.handleLine(line),
            onLog: (message) => options.onLog?.("error", message),
          })
        : new StdioTransport({
            command: options.server.command ?? "",
            args: options.server.args ?? [],
            env: options.server.env,
            ...(options.server.cwd ? { cwd: options.server.cwd } : {}),
            onLine: (line) => this.handleLine(line),
            onStderr: (chunk) => options.onLog?.("stderr", chunk.trimEnd()),
            onClose: (reason) => this.handleTransportClose(reason),
          }));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pid(): number | undefined {
    return this.transport instanceof StdioTransport ? this.transport.pid : undefined;
  }

  async request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.closed) throw new Error(this.closeReason || "MCP 连接已关闭");
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 尽量让 Server 停止已经超时的工作；协议不保证支持，失败也不影响本地超时。
        this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        reject(new Error(`MCP 请求超时（${method}, ${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        timer,
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        this.transport.send(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try {
      this.transport.send(JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }));
    } catch {
      // 通知失败由连接关闭流程处理
    }
  }

  async close(reason = "客户端关闭"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.rejectAll(new Error(`MCP 连接已关闭：${reason}`));
    await this.transport.close();
  }

  private handleTransportClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.rejectAll(new Error(`MCP Server "${this.server.name}" 连接断开：${reason}`));
    this.options.onClosed?.(reason);
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.options.onLog?.("error", `收到非 JSON 输出：${line.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.options.onLog?.("error", "收到非法 JSON-RPC 消息");
      return;
    }

    const record = message as Record<string, unknown>;
    const hasId = typeof record.id === "number" || typeof record.id === "string";

    if (hasId && ("result" in record || "error" in record)) {
      this.handleResponse(record);
      return;
    }
    if (hasId && typeof record.method === "string") {
      void this.handleServerRequest(record);
      return;
    }
    if (typeof record.method === "string") {
      this.handleNotification(record);
    }
  }

  private handleResponse(record: Record<string, unknown>): void {
    const id = Number(record.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);

    if (record.error && typeof record.error === "object") {
      const error = record.error as Record<string, unknown>;
      const message = typeof error.message === "string" ? error.message : "MCP 调用失败";
      const code = typeof error.code === "number" ? error.code : -32603;
      pending.reject(new McpRpcError(code, message, error.data));
      return;
    }
    pending.resolve(record.result);
  }

  private handleNotification(record: Record<string, unknown>): void {
    const method = String(record.method);
    const params = (record.params ?? {}) as Record<string, unknown>;
    if (method === "notifications/tools/list_changed") {
      this.options.onToolsChanged?.();
      return;
    }
    if (method === "notifications/message") {
      const level = typeof params.level === "string" ? params.level : "info";
      const text = typeof params.data === "string" ? params.data : JSON.stringify(params.data ?? "");
      this.options.onLog?.(level, text);
      return;
    }
    if (method === "notifications/progress") return;
    this.options.onLog?.("debug", `未处理的通知：${method}`);
  }

  /** 处理 Server 发起的请求（roots/list、ping），其他一律 method not found。 */
  private async handleServerRequest(record: Record<string, unknown>): Promise<void> {
    const id = record.id;
    const method = String(record.method);
    const reply = (payload: Record<string, unknown>): void => {
      try {
        this.transport.send(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
      } catch {
        // 连接已断
      }
    };

    if (method === "ping") {
      reply({ result: {} });
      return;
    }
    if (method === "roots/list") {
      reply({
        result: {
          roots: [{ uri: pathToFileURL(WORKSPACE).href, name: path.basename(WORKSPACE) }],
        },
      });
      return;
    }
    reply({ error: { code: -32601, message: `不支持的方法：${method}` } });
  }
}
