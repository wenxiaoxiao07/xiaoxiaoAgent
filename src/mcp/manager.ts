import { loadMcpConfig, type LoadedMcpConfig, type ResolvedMcpServer } from "./config.js";
import { McpConnection, MCP_PROTOCOL_VERSION } from "./connection.js";
import type { Risk } from "../permissions.js";

export type McpServerState = "disabled" | "connecting" | "ready" | "error" | "closed";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  transport: "stdio" | "streamable-http";
  toolCount: number;
  error?: string;
  stderr?: string;
  protocolVersion?: string;
}

export interface McpToolInfo {
  server: string;
  /** MCP Server 里的原始工具名。 */
  name: string;
  /** 暴露给模型的唯一工具名 mcp_<server>_<tool>。 */
  qualifiedName: string;
  /** 去重前的名字，避免多次刷新时在已加后缀的名字上继续叠加。 */
  baseQualifiedName: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  safety: Risk;
}

export interface McpCallResult {
  text: string;
  isError: boolean;
}

interface ServerRuntime {
  config: ResolvedMcpServer;
  state: McpServerState;
  connection?: McpConnection;
  tools: McpToolInfo[];
  error?: string;
  stderr: string;
  protocolVersion?: string;
  refreshing: boolean;
  reconnectAttempts: number;
  reconnectTimer?: NodeJS.Timeout;
}

const MAX_LIST_PAGES = 50;
const MAX_STDERR_CHARS = 4_000;
const TOOL_NAME_MAX = 64;
/** MCP 层先做 100k 上限，避免超大结果常驻内存；最终仍由 ToolSet 截到 30k。 */
const MAX_RESULT_CHARS = 100_000;

export interface McpManagerOptions {
  onChange?: () => void;
  log?: (message: string) => void;
}

/**
 * 管理所有 MCP Server 的生命周期、工具目录与调用。
 * 单个 Server 失败只影响它自己，不影响内置工具和 Agent 启动。
 */
export class McpManager {
  private readonly options: McpManagerOptions;
  private readonly servers = new Map<string, ServerRuntime>();
  private loaded?: LoadedMcpConfig;
  private configPath = "";
  private configError?: string;
  private warnings: string[] = [];
  private started = false;
  private stopping = false;

  constructor(options: McpManagerOptions = {}) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    let loaded: LoadedMcpConfig;
    try {
      loaded = loadMcpConfig();
    } catch (error) {
      this.configError = error instanceof Error ? error.message : String(error);
      this.configPath = "";
      this.log(`[mcp] ${this.configError}`);
      this.emitChange();
      return;
    }

    this.loaded = loaded;
    this.configPath = loaded.path;
    this.warnings = loaded.warnings;
    for (const warning of loaded.warnings) this.log(`[mcp] 警告：${warning}`);

    const configs = Object.values(loaded.config.servers);
    for (const config of configs) {
      this.servers.set(config.name, {
        config,
        state: config.enabled === false ? "disabled" : "connecting",
        tools: [],
        stderr: "",
        refreshing: false,
        reconnectAttempts: 0,
      });
    }
    this.emitChange();

    await Promise.allSettled(
      configs
        .filter((config) => config.enabled !== false)
        .map((config) => this.connectServer(config)),
    );
    // 并发连接时每个 Server 各自完成，最后统一按 Map 顺序去重，保证名字稳定。
    this.dedupeToolNames();
    this.emitChange();
  }

  getDiagnostics(): {
    configPath: string;
    configExists: boolean;
    configError?: string;
    warnings: string[];
    servers: McpServerStatus[];
  } {
    return {
      configPath: this.configPath || this.loaded?.path || "",
      configExists: this.loaded?.exists ?? false,
      ...(this.configError ? { configError: this.configError } : {}),
      warnings: [...this.warnings],
      servers: this.listServers(),
    };
  }

  listServers(): McpServerStatus[] {
    return [...this.servers.values()].map((runtime) => ({
      name: runtime.config.name,
      state: runtime.state,
      transport: runtime.config.type,
      toolCount: runtime.tools.length,
      ...(runtime.error ? { error: runtime.error } : {}),
      ...(runtime.stderr ? { stderr: runtime.stderr } : {}),
      ...(runtime.protocolVersion ? { protocolVersion: runtime.protocolVersion } : {}),
    }));
  }

  listTools(): McpToolInfo[] {
    return [...this.servers.values()]
      .filter((runtime) => runtime.state === "ready")
      .flatMap((runtime) => runtime.tools.map((tool) => ({ ...tool })));
  }

  findTool(qualifiedName: string): McpToolInfo | undefined {
    return this.listTools().find((tool) => tool.qualifiedName === qualifiedName);
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const runtime = this.servers.get(serverName);
    if (!runtime) throw new Error(`未知的 MCP Server：${serverName}`);
    if (runtime.state !== "ready" || !runtime.connection) {
      throw new Error(`MCP Server "${serverName}" 当前不可用（${runtime.state}）`);
    }

    const result = await runtime.connection.request<Record<string, unknown>>(
      "tools/call",
      { name: toolName, arguments: args },
      runtime.config.toolTimeoutMs,
    );

    const content = Array.isArray(result?.content) ? result.content : [];
    const parts: string[] = [];
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const part = raw as Record<string, unknown>;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push(part.text);
      } else if (part.type === "resource" && part.resource && typeof part.resource === "object") {
        const resource = part.resource as Record<string, unknown>;
        if (typeof resource.text === "string") parts.push(resource.text);
        else if (typeof resource.uri === "string") parts.push(`[资源 ${resource.uri}]`);
      } else if (part.type === "image" || part.type === "audio") {
        parts.push(`[${part.type === "image" ? "图片" : "音频"}内容已省略]`);
      } else if (part.type) {
        parts.push(`[${String(part.type)} 内容]`);
      }
    }

    let text = parts.join("\n").trim();
    if (!text && result?.structuredContent !== undefined) {
      text = JSON.stringify(result.structuredContent, null, 2);
    }
    if (!text) text = "（工具返回空结果）";
    if (text.length > MAX_RESULT_CHARS) {
      const half = Math.floor(MAX_RESULT_CHARS / 2);
      text =
        `${text.slice(0, half)}\\n\\n[...MCP 结果超过 ${MAX_RESULT_CHARS} 字符，中间省略...]\\n\\n` +
        text.slice(-half);
    }
    return { text, isError: result?.isError === true };
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const runtimes = [...this.servers.values()];
    await Promise.allSettled(
      runtimes.map(async (runtime) => {
        if (runtime.reconnectTimer) {
          clearTimeout(runtime.reconnectTimer);
          runtime.reconnectTimer = undefined;
        }
        await runtime.connection?.close("服务关闭");
        runtime.connection = undefined;
        runtime.state = "closed";
        runtime.tools = [];
      }),
    );
    this.emitChange();
  }

  private async connectServer(config: ResolvedMcpServer): Promise<void> {
    const runtime = this.servers.get(config.name);
    if (!runtime || this.stopping) return;

    runtime.state = "connecting";
    runtime.error = undefined;

    let connection: McpConnection;
    try {
      connection = new McpConnection({
        server: config,
        onToolsChanged: () => {
          void this.refreshTools(config.name);
        },
        onClosed: (reason) => this.markClosed(config.name, reason),
        onLog: (level, message) => {
          if (!message) return;
          if (level === "stderr") {
            runtime.stderr = `${runtime.stderr}${runtime.stderr ? "\n" : ""}${message}`.slice(-MAX_STDERR_CHARS);
          } else {
            this.log(`[mcp:${config.name}] ${level}: ${message}`);
          }
        },
      });
    } catch (error) {
      runtime.state = "error";
      runtime.error = `启动失败：${error instanceof Error ? error.message : String(error)}`;
      this.emitChange();
      this.log(`[mcp:${config.name}] ${runtime.error}`);
      return;
    }

    runtime.connection = connection;

    try {
      const result = await connection.request<Record<string, unknown>>(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { roots: { listChanged: false } },
          clientInfo: { name: "nami-agent", version: "1.0.0" },
        },
        config.connectTimeoutMs,
      );
      const protocolVersion =
        result && typeof result.protocolVersion === "string" ? result.protocolVersion : "";
      runtime.protocolVersion = protocolVersion || undefined;
      if (protocolVersion && protocolVersion !== MCP_PROTOCOL_VERSION) {
        this.log(
          `[mcp:${config.name}] 协议版本 ${protocolVersion} 与客户端 ${MCP_PROTOCOL_VERSION} 不同，按兼容模式继续`,
        );
      }

      connection.notify("notifications/initialized");
      runtime.tools = await this.fetchTools(runtime);
      this.dedupeToolNames();
      runtime.state = "ready";
      runtime.error = undefined;
      runtime.reconnectAttempts = 0;
      this.emitChange();
      this.log(`[mcp:${config.name}] 已连接，${runtime.tools.length} 个工具`);
    } catch (error) {
      runtime.error = error instanceof Error ? error.message : String(error);
      runtime.state = "error";
      runtime.tools = [];
      await connection.close("初始化失败").catch(() => undefined);
      runtime.connection = undefined;
      this.emitChange();
      this.log(`[mcp:${config.name}] 连接失败：${runtime.error}`);
      // 初次启动失败只标记错误；重连尝试失败才继续退避，避免坏配置无限刷日志。
      if (runtime.reconnectAttempts > 0) this.scheduleReconnect(runtime, runtime.error);
    }
  }

  private async fetchTools(runtime: ServerRuntime): Promise<McpToolInfo[]> {
    const connection = runtime.connection;
    if (!connection) return [];

    const server = runtime.config;
    const collected: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = await connection.request<Record<string, unknown>>(
        "tools/list",
        cursor ? { cursor } : {},
        server.connectTimeoutMs,
      );
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      for (const tool of tools) {
        if (tool && typeof tool === "object") collected.push(tool as Record<string, unknown>);
      }
      const next = typeof result?.nextCursor === "string" ? result.nextCursor : "";
      if (!next) break;
      cursor = next;
    }

    const used = new Set<string>();
    const infos: McpToolInfo[] = [];
    for (const raw of collected) {
      const name = typeof raw.name === "string" ? raw.name.trim() : "";
      if (!name) continue;
      if (server.allowedTools && !server.allowedTools.includes(name)) continue;
      if (server.deniedTools?.includes(name)) continue;

      const policy = server.tools?.[name];
      const title =
        raw.annotations && typeof raw.annotations === "object"
          ? (raw.annotations as Record<string, unknown>).title
          : undefined;
      const rawDescription = typeof raw.description === "string" ? raw.description.trim() : "";
      const heading = `[MCP:${server.name}] ${typeof title === "string" && title ? title : name}`;
      const customDescription = policy?.description?.trim() ?? "";
      const description = customDescription
        ? `${heading}\n${customDescription}`
        : rawDescription
          ? `${heading}\n${rawDescription}`
          : heading;

      const qualifiedName = uniqueToolName(server.name, name, used);
      infos.push({
        server: server.name,
        name,
        qualifiedName,
        baseQualifiedName: qualifiedName,
        ...(typeof title === "string" && title ? { title } : {}),
        description,
        inputSchema: normalizeInputSchema(raw.inputSchema),
        safety: policy?.safety ?? server.risk ?? "confirm",
      });
    }
    return infos;
  }

  /**
   * 不同 Server 的名字规范化后仍可能撞名（例如 a_b/c 与 a/b_c）。
   * 这里做全局去重；保留先到者的名字，后来者追加 _2、_3。
   */
  private dedupeToolNames(): void {
    const used = new Set<string>();
    for (const runtime of this.servers.values()) {
      for (const tool of runtime.tools) {
        const base = tool.baseQualifiedName;
        let candidate = base;
        let suffix = 2;
        while (used.has(candidate)) {
          const text = `_${suffix++}`;
          candidate = `${base.slice(0, TOOL_NAME_MAX - text.length)}${text}`;
        }
        tool.qualifiedName = candidate;
        used.add(candidate);
      }
    }
  }

  /** 每次 Agent 运行开始前刷新一次目录，避免使用上一回合的过期工具列表。 */
  async refreshAll(): Promise<void> {
    const names = [...this.servers.values()]
      .filter((runtime) => runtime.state === "ready")
      .map((runtime) => runtime.config.name);
    await Promise.allSettled(names.map((name) => this.refreshTools(name)));
    this.dedupeToolNames();
    this.emitChange();
  }

  private async refreshTools(serverName: string): Promise<void> {
    const runtime = this.servers.get(serverName);
    if (!runtime || runtime.refreshing || runtime.state !== "ready") return;
    runtime.refreshing = true;
    try {
      runtime.tools = await this.fetchTools(runtime);
      this.dedupeToolNames();
      this.emitChange();
    } catch (error) {
      this.log(
        `[mcp:${serverName}] 刷新工具列表失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      runtime.refreshing = false;
    }
  }

  private markClosed(serverName: string, reason: string): void {
    const runtime = this.servers.get(serverName);
    if (!runtime) return;
    runtime.connection = undefined;
    runtime.tools = [];
    if (this.stopping) {
      runtime.state = "closed";
      this.emitChange();
      return;
    }
    this.scheduleReconnect(runtime, reason);
  }

  /** 断线后按 1s / 2s / 5s 退避重连，最多 3 次；避免 Server 崩溃把 Agent 拖死。 */
  private scheduleReconnect(runtime: ServerRuntime, reason: string): void {
    if (runtime.reconnectTimer || runtime.reconnectAttempts >= 3) {
      runtime.state = "error";
      runtime.error = `连接断开：${reason}`;
      this.emitChange();
      return;
    }
    const delays = [1_000, 2_000, 5_000];
    const delay = delays[Math.min(runtime.reconnectAttempts, delays.length - 1)];
    runtime.reconnectAttempts += 1;
    runtime.state = "connecting";
    runtime.error = `连接断开：${reason}；${Math.round(delay / 1000)} 秒后重连（${runtime.reconnectAttempts}/3）`;
    this.emitChange();
    this.log(`[mcp:${runtime.config.name}] ${runtime.error}`);
    runtime.reconnectTimer = setTimeout(() => {
      runtime.reconnectTimer = undefined;
      if (this.stopping) return;
      void this.connectServer(runtime.config);
    }, delay);
    runtime.reconnectTimer.unref?.();
  }

  private emitChange(): void {
    try {
      this.options.onChange?.();
    } catch (error) {
      this.log(`[mcp] 状态回调失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private log(message: string): void {
    if (this.options.log) this.options.log(message);
    else console.error(message);
  }
}

function sanitizePart(value: string, max: number): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, max)
    .replace(/_+$/g, "");
  return cleaned || "tool";
}

function uniqueToolName(server: string, tool: string, used: Set<string>): string {
  const prefix = `mcp_${sanitizePart(server, 20)}_`;
  const base = `${prefix}${sanitizePart(tool, Math.max(1, TOOL_NAME_MAX - prefix.length))}`.slice(
    0,
    TOOL_NAME_MAX,
  );
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const text = `_${suffix++}`;
    candidate = `${base.slice(0, TOOL_NAME_MAX - text.length)}${text}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * MCP 的 inputSchema 一般是 JSON Schema object。
 * 非 object 的 Schema 会降级为空对象（并允许额外字段），
 * 不能包装成 { input: ... }——那会把模型给的参数改形，Server 反而收不到。
 */
function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  const schema = { ...(raw as Record<string, unknown>) };
  if (schema.type !== "object") {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  if (!schema.properties || typeof schema.properties !== "object") {
    schema.properties = {};
  }
  return schema;
}
