import type { JsonLineTransport } from "./connection.js";

export interface HttpTransportOptions {
  url: string;
  headers: Record<string, string>;
  onLine(line: string): void;
  onLog?(message: string): void;
}

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
}

/**
 * Streamable HTTP 传输。
 *
 * 每个 JSON-RPC 请求独立 POST；响应可能是 application/json，也可能是
 * text/event-stream（SSE）。SSE 的每个 data 事件都按一行 JSON 交给上层，
 * 因此连接层仍然只需要处理「一行一个消息」。
 *
 * 注意：Streamable HTTP 没有长连接可复用，close() 只中止正在进行的请求；
 * 已建立的 SSE 流会随 AbortController 一起取消。
 */
export class HttpTransport implements JsonLineTransport {
  private readonly options: HttpTransportOptions;
  private readonly abort = new AbortController();
  private sessionId?: string;
  private closed = false;

  constructor(options: HttpTransportOptions) {
    this.options = options;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  send(line: string): void {
    if (this.closed) throw new Error("MCP HTTP 连接已关闭");
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch (error) {
      this.options.onLog?.(`无法解析要发送的 JSON-RPC：${String(error)}`);
      return;
    }
    void this.post(line, message);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
  }

  private async post(line: string, message: JsonRpcMessage): Promise<void> {
    const headers: Record<string, string> = {
      ...this.options.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;

    let response: Response;
    try {
      response = await fetch(this.options.url, {
        method: "POST",
        headers,
        body: line,
        signal: this.abort.signal,
      });
    } catch (error) {
      if (this.closed) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.failRequest(message, -32000, `MCP HTTP 请求失败：${reason}`);
      return;
    }

    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      const messageText = classifyHttpError(response.status, detail);
      this.failRequest(message, -32000, messageText);
      return;
    }

    // 通知类请求通常返回 202，没有响应体。
    if (response.status === 202) return;

    const contentType = response.headers.get("content-type") ?? "";
    try {
      if (contentType.includes("text/event-stream")) {
        await this.readSse(response);
      } else {
        const text = await response.text();
        if (!text.trim()) return;
        // 兼容服务端返回单个对象或 JSON 数组。
        const parsed: unknown = JSON.parse(text);
        if (Array.isArray(parsed)) {
          for (const item of parsed) this.emit(item);
        } else {
          this.emit(parsed);
        }
      }
    } catch (error) {
      if (this.closed) return;
      this.failRequest(message, -32000, `MCP HTTP 响应解析失败：${String(error)}`);
    }
  }

  private async readSse(response: Response): Promise<void> {
    if (!response.body) {
      this.failRequest({}, -32000, "MCP HTTP 返回了 SSE，但没有响应体");
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = this.consumeEvents(buffer);
    }
    buffer += decoder.decode();
    this.consumeEvents(buffer, true);
  }

  private consumeEvents(input: string, flush = false): string {
    const normalized = input.replace(/\r\n/g, "\n");
    const chunks = normalized.split("\n\n");
    const rest = chunks.pop() ?? "";
    for (const chunk of chunks) this.handleSseEvent(chunk);
    if (flush && rest.trim()) this.handleSseEvent(rest);
    return flush ? "" : rest;
  }

  private handleSseEvent(chunk: string): void {
    const data: string[] = [];
    for (const line of chunk.split("\n")) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0) return;
    const payload = data.join("\n");
    if (!payload.trim() || payload === "[DONE]") return;
    try {
      this.emit(JSON.parse(payload));
    } catch (error) {
      this.options.onLog?.(`忽略非 JSON 的 SSE 事件：${String(error)}`);
    }
  }

  private emit(value: unknown): void {
    if (!value || typeof value !== "object") return;
    this.options.onLine(JSON.stringify(value));
  }

  private failRequest(message: JsonRpcMessage, code: number, text: string): void {
    // 通知没有 id，无法回错误；只记录日志，不打断后续调用。
    if (message.id === undefined) {
      this.options.onLog?.(text);
      return;
    }
    this.options.onLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: { code, message: text },
      }),
    );
  }
}

function classifyHttpError(status: number, detail: string): string {
  const suffix = detail.trim() ? `：${detail.trim().slice(0, 300)}` : "";
  if (status === 401 || status === 403) {
    return `MCP HTTP 鉴权失败（${status}），请检查 headers 中的 Token${suffix}`;
  }
  if (status === 404) {
    return `MCP HTTP 端点不存在（404），或会话已过期，请检查 url / 重启连接${suffix}`;
  }
  if (status === 429) {
    return `MCP HTTP 被限流（429），请稍后重试${suffix}`;
  }
  if (status >= 500) {
    return `MCP HTTP 服务端错误（${status}）${suffix}`;
  }
  return `MCP HTTP 请求失败（${status}）${suffix}`;
}
