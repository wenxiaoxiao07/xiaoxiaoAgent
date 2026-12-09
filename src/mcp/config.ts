import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Risk } from "../permissions.js";
import { resolveInWorkspace, WORKSPACE } from "../permissions.js";

/**
 * MCP 配置（用户级，不在工作区内）。
 *
 * 安全边界：MCP Server 可以启动任意子进程，因此配置文件必须放在 Agent
 * 能写的工作区之外。Agent 通过 write_file / run_shell 无法修改它，
 * 也就不能自己给自己加一个「执行任意命令」的 Server。
 */

export const MCP_CONFIG_VERSION = 1;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

export interface McpToolPolicy {
  /** safe = 只读自动放行；confirm / deny。MCP 工具默认 confirm。 */
  safety?: Risk;
  /** 覆盖展示给模型的描述（仍会带 [MCP:server] 前缀）。 */
  description?: string;
}

export interface McpServerConfig {
  type?: "stdio" | "streamable-http";
  enabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
  /** 兼容设计稿：timeoutMs 是 toolTimeoutMs 的别名。 */
  timeoutMs?: number;
  toolTimeoutMs?: number;
  /** 兼容设计稿：Server 级默认风险，可被单工具配置覆盖。 */
  risk?: Risk;
  /** 不填表示全部工具；填了只暴露这些原始工具名。 */
  allowedTools?: string[];
  /** 兼容设计稿：tools.allow 会与 allowedTools 取交集。 */
  deniedTools?: string[];
  /** 按原始工具名配置风险等级与描述。 */
  tools?: Record<string, McpToolPolicy>;
}

export interface McpConfig {
  version?: number;
  servers: Record<string, McpServerConfig>;
}

export interface ResolvedMcpConfig {
  version: number;
  servers: Record<string, ResolvedMcpServer>;
}

export interface LoadedMcpConfig {
  path: string;
  exists: boolean;
  config: ResolvedMcpConfig;
  warnings: string[];
}

export interface ResolvedMcpServer extends McpServerConfig {
  name: string;
  type: "stdio" | "streamable-http";
  connectTimeoutMs: number;
  toolTimeoutMs: number;
  env: Record<string, string>;
  headers: Record<string, string>;
}

const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;

export function mcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NAMI_MCP_CONFIG?.trim();
  if (override) return path.resolve(override);
  return path.join(homedir(), ".nami-agent", "mcp.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${field} 必须是对象`);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") throw new Error(`${field}.${key} 必须是字符串`);
    result[key] = item;
  }
  return result;
}

function expandEnv(value: string, field: string, env: NodeJS.ProcessEnv): string {
  return value.replace(ENV_REF_RE, (_, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) {
      throw new Error(`${field} 引用了未设置的环境变量 \${${name}}`);
    }
    return resolved;
  });
}

function stringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${field} 必须是字符串数组`);
  }
  return value;
}

function timeout(value: unknown, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} 必须是数字（毫秒）`);
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(value)));
}

function parseServer(name: string, raw: unknown, env: NodeJS.ProcessEnv): ResolvedMcpServer {
  if (!SERVER_NAME_RE.test(name)) {
    throw new Error(`Server 名 "${name}" 不合法，只能包含字母、数字、.、_、-，长度 1~40`);
  }
  if (!isRecord(raw)) throw new Error(`servers.${name} 必须是对象`);

  const type = raw.type ?? "stdio";
  if (type !== "stdio" && type !== "streamable-http") {
    throw new Error(`servers.${name}.type 只能是 "stdio" 或 "streamable-http"`);
  }

  const serverRisk = raw.risk;
  if (serverRisk !== undefined && serverRisk !== "safe" && serverRisk !== "confirm" && serverRisk !== "deny") {
    throw new Error(`servers.${name}.risk 只能是 safe / confirm / deny`);
  }

  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const urlRaw = typeof raw.url === "string" ? raw.url.trim() : "";
  const url = urlRaw ? expandEnv(urlRaw, `servers.${name}.url`, env) : "";
  if (type === "stdio" && !command) {
    throw new Error(`servers.${name} 是 stdio 类型，缺少 command`);
  }
  if (type === "streamable-http") {
    if (!url) throw new Error(`servers.${name} 是 streamable-http 类型，缺少 url`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`servers.${name}.url 不是合法 URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`servers.${name}.url 只支持 http/https`);
    }
  }

  const cwdRaw = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  let cwd: string | undefined;
  if (cwdRaw) {
    // 设计稿支持 ${WORKSPACE}；先替换它，再展开其他环境变量。
    const withWorkspace = cwdRaw.replace(/\$\{WORKSPACE\}/g, WORKSPACE);
    const expanded = expandEnv(withWorkspace, `servers.${name}.cwd`, env);
    const resolved = resolveInWorkspace(expanded);
    if (!resolved) {
      throw new Error(`servers.${name}.cwd 必须在工作区 ${WORKSPACE} 内`);
    }
    cwd = resolved;
  }

  const toolsRaw = raw.tools;
  let tools: Record<string, McpToolPolicy> | undefined;
  let toolsAllow: string[] | undefined;
  let toolsDeny: string[] | undefined;
  const toolsRisk: Record<string, Risk> = {};
  if (toolsRaw !== undefined) {
    if (!isRecord(toolsRaw)) throw new Error(`servers.${name}.tools 必须是对象`);
    tools = {};
    for (const [toolName, policyRaw] of Object.entries(toolsRaw)) {
      // 设计稿写法：tools.allow / tools.deny / tools.risk
      if (toolName === "allow") {
        toolsAllow = stringArray(policyRaw, `servers.${name}.tools.allow`);
        continue;
      }
      if (toolName === "deny") {
        toolsDeny = stringArray(policyRaw, `servers.${name}.tools.deny`);
        continue;
      }
      if (toolName === "risk") {
        if (!isRecord(policyRaw)) throw new Error(`servers.${name}.tools.risk 必须是对象`);
        for (const [riskTool, riskValue] of Object.entries(policyRaw)) {
          if (riskValue !== "safe" && riskValue !== "confirm" && riskValue !== "deny") {
            throw new Error(`servers.${name}.tools.risk.${riskTool} 只能是 safe / confirm / deny`);
          }
          toolsRisk[riskTool] = riskValue;
        }
        continue;
      }

      if (!isRecord(policyRaw)) throw new Error(`servers.${name}.tools.${toolName} 必须是对象`);
      const safety = policyRaw.safety;
      if (safety !== undefined && safety !== "safe" && safety !== "confirm" && safety !== "deny") {
        throw new Error(`servers.${name}.tools.${toolName}.safety 只能是 safe / confirm / deny`);
      }
      const description = policyRaw.description;
      if (description !== undefined && typeof description !== "string") {
        throw new Error(`servers.${name}.tools.${toolName}.description 必须是字符串`);
      }
      tools[toolName] = {
        ...(safety === undefined ? {} : { safety }),
        ...(typeof description === "string" ? { description } : {}),
      };
    }
  }

  const allowedFromTop = stringArray(raw.allowedTools, `servers.${name}.allowedTools`);
  let allowedTools: string[] | undefined;
  if (allowedFromTop && toolsAllow) {
    // 两处都写时取交集，避免“以为收窄了，实际扩大了”。
    const second = new Set(toolsAllow);
    allowedTools = allowedFromTop.filter((tool) => second.has(tool));
  } else {
    allowedTools = allowedFromTop ?? toolsAllow;
  }

  const deniedFromTop = stringArray(raw.deniedTools, `servers.${name}.deniedTools`);
  const deniedTools = [...new Set([...(deniedFromTop ?? []), ...(toolsDeny ?? [])])];

  // 把 tools.risk 合并进统一策略表；显式的 tools.<name>.safety 优先。
  for (const [riskTool, risk] of Object.entries(toolsRisk)) {
    tools = tools ?? {};
    tools[riskTool] = { ...(tools[riskTool] ?? {}), safety: tools[riskTool]?.safety ?? risk };
  }

  const envMap = stringMap(raw.env, `servers.${name}.env`);
  const headersMap = stringMap(raw.headers, `servers.${name}.headers`);
  const resolvedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(envMap)) {
    resolvedEnv[key] = expandEnv(value, `servers.${name}.env.${key}`, env);
  }
  const resolvedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headersMap)) {
    resolvedHeaders[key] = expandEnv(value, `servers.${name}.headers.${key}`, env);
  }

  return {
    name,
    type,
    ...(command ? { command } : {}),
    ...(url ? { url } : {}),
    ...(cwd ? { cwd } : {}),
    ...(raw.enabled === false ? { enabled: false } : {}),
    ...(raw.args === undefined ? {} : { args: stringArray(raw.args, `servers.${name}.args`) }),
    env: resolvedEnv,
    headers: resolvedHeaders,
    ...(serverRisk === undefined ? {} : { risk: serverRisk }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(deniedTools.length === 0 ? {} : { deniedTools }),
    ...(tools ? { tools } : {}),
    connectTimeoutMs: timeout(
      raw.connectTimeoutMs,
      DEFAULT_CONNECT_TIMEOUT_MS,
      `servers.${name}.connectTimeoutMs`,
    ),
    // 设计稿的 timeoutMs 作为 toolTimeoutMs 的兼容别名；显式 toolTimeoutMs 优先。
    toolTimeoutMs: timeout(
      raw.toolTimeoutMs ?? raw.timeoutMs,
      DEFAULT_TOOL_TIMEOUT_MS,
      `servers.${name}.toolTimeoutMs`,
    ),
  };
}

/** 读取并校验配置；文件不存在返回空配置（不报错），JSON/字段错误抛错。 */
export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): LoadedMcpConfig {
  const file = mcpConfigPath(env);
  const warnings: string[] = [];

  const disabled = /^(1|true|yes|on)$/i.test(env.NAMI_MCP_DISABLE?.trim() ?? "");
  if (disabled) {
    warnings.push("NAMI_MCP_DISABLE 已设置，本次启动不加载任何 MCP Server");
    return {
      path: file,
      exists: existsSync(file),
      config: { version: MCP_CONFIG_VERSION, servers: {} },
      warnings,
    };
  }

  // 配置里能写 command/bearer token，等价于「允许启动任意进程」。
  // 它必须放在 Agent 的写权限之外，否则模型可以改配置给自己加一个 Server。
  if (resolveInWorkspace(file) !== null) {
    throw new Error(
      `MCP 配置文件不能位于工作区 ${WORKSPACE} 内：${file}。请放到用户目录（默认 ~/.nami-agent/mcp.json）。`,
    );
  }

  if (!existsSync(file)) {
    return { path: file, exists: false, config: { version: MCP_CONFIG_VERSION, servers: {} }, warnings };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`MCP 配置不是合法 JSON：${file}（${message}）`);
  }
  if (!isRecord(raw)) throw new Error(`MCP 配置根节点必须是对象：${file}`);

  const version = raw.version;
  if (version !== undefined && version !== MCP_CONFIG_VERSION) {
    warnings.push(`配置 version=${String(version)}，当前只支持 ${MCP_CONFIG_VERSION}`);
  }
  if (raw.servers !== undefined && raw.mcpServers !== undefined) {
    throw new Error(`MCP 配置不能同时包含 servers 与 mcpServers，请只保留一种：${file}`);
  }
  const serversRaw = isRecord(raw.servers)
    ? raw.servers
    : isRecord(raw.mcpServers)
      ? raw.mcpServers
      : null;
  if (!serversRaw) {
    throw new Error(`MCP 配置缺少 servers 对象（兼容旧写法 mcpServers）：${file}`);
  }
  if (raw.mcpServers !== undefined) {
    warnings.push("顶层 mcpServers 是兼容别名，建议改为 servers");
  }

  const servers: Record<string, ResolvedMcpServer> = {};
  const errors: string[] = [];
  for (const [name, server] of Object.entries(serversRaw)) {
    try {
      servers[name] = parseServer(name, server, env);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length > 0) {
    throw new Error(`MCP 配置有 ${errors.length} 处错误：\n- ${errors.join("\n- ")}`);
  }

  if (process.platform !== "win32") {
    try {
      const mode = statSync(file).mode & 0o777;
      if (mode & 0o077) {
        warnings.push(
          `MCP 配置权限 ${mode.toString(8)} 过宽，建议 chmod 600 ${file}（里面可能有 API Key）`,
        );
      }
    } catch {
      // 读不到权限不影响启动
    }
  }

  return {
    path: file,
    exists: true,
    config: { version: MCP_CONFIG_VERSION, servers },
    warnings,
  };
}

/** 把校验后的配置展开成数组，方便并行连接。 */
export function enabledServers(config: ResolvedMcpConfig): ResolvedMcpServer[] {
  return Object.values(config.servers).filter((server) => server.enabled !== false);
}
