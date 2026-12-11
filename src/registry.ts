import type OpenAI from "openai";
import {
  permission as globalPermission,
  type AgentActor,
  type PermissionManager,
  type Risk,
  type ToolMeta,
} from "./permissions.js";

/**
 * 工具注册表（数据驱动）
 * - 每个工具 = 一份 schema（给模型看）+ 一个 run 函数（真正执行）
 * - 新增工具只需要 defineTool 一次，不用改主循环
 *
 * 运行时使用 ToolSet 注入：内置工具和 MCP 工具都注册进同一个 ToolSet，
 * runLoop 不再直接依赖模块级全局表，权限 / 截断 / 错误兜底只有一份实现。
 */

export type ToolArgs = Record<string, unknown>;

export type ToolRun = (args: ToolArgs) => Promise<string> | string;

/**
 * 是否有进展的判定：
 * - 固定布尔值：整个工具都是有进展 / 都不是
 * - 函数：按本次参数决定（如 run_shell 只有写文件类命令才算有进展）
 */
export type ProgressCheck = boolean | ((args: ToolArgs) => boolean);

export interface ToolDef {
  /** OpenAI / DeepSeek 的 function calling 格式 */
  schema: OpenAI.ChatCompletionTool;
  /** 真正执行逻辑，参数是模型返回的 arguments 对象 */
  run: ToolRun;
  /**
   * 风险声明，影响 permissions 的判定：
   * safe = 只读直接放行；confirm = 人工确认（默认）；deny = 永久禁用。
   * 不写时按 confirm 处理（fail-closed），新工具不会裸奔。
   */
  risk?: Risk;
  /**
   * 执行前的纯检查（可选）：返回字符串表示「不执行，直接把这句话返回给模型」。
   * 它在权限判定之前运行，所以被拦下的调用不会弹确认、也不会真正执行。
   * 典型用途：命令方言不对（Windows 上写 ls）、参数明显非法时，快速纠正模型。
   */
  preflight?: (args: ToolArgs) => string | null;
  /**
   * 成功执行后是否代表工作区状态发生了变化。
   * runLoop 会据此推进重复检测的状态水位，避免「改完再验证」被误判成死循环。
   * 写操作不确定时请给函数，按参数判断，避免把只读调用误标成有进展。
   */
  progress?: ProgressCheck;
  /** 工具来源；MCP 工具会带上 server / 原始工具名，供确认弹窗和轨迹展示。 */
  meta?: ToolMeta;
  /** true 表示工具不会修改工作区；explore 子智能体只拿到这类内置工具。 */
  readOnly?: boolean;
  /** true 表示只允许主 Agent 使用；子智能体工具集会过滤掉。 */
  mainOnly?: boolean;
  /** true 表示这轮工具执行成功后应立即结束当前 run（如 submit_plan）。 */
  endsRun?: boolean;
}

/** 工具返回给模型的最大字符数，超出部分保留头尾（避免撑爆上下文） */
export const MAX_OUTPUT_CHARS = 30_000;

/** OpenAI 规定：工具名只能包含字母、数字、下划线和短横线，最长 64 */
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function truncateText(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return (
    `${text.slice(0, half)}\n\n[...输出过长，中间省略 ${text.length - limit} 字符...]\n\n` +
    text.slice(-half)
  );
}

function validateTool(def: ToolDef): string {
  const fn = def?.schema?.function;
  if (!fn || (def.schema as { type?: string }).type !== "function") {
    throw new Error("registerTool：schema 必须是 function 类型");
  }
  if (!TOOL_NAME_RE.test(fn.name)) {
    throw new Error(
      `registerTool：工具名 "${fn.name}" 不合法，只能包含字母、数字、_、-，长度 1~64`
    );
  }
  if (typeof fn.description !== "string" || fn.description.trim() === "") {
    throw new Error(`registerTool：工具 "${fn.name}" 缺少 description，模型无法判断什么时候该用它`);
  }
  const parameters = fn.parameters as { type?: unknown } | undefined;
  if (
    !parameters ||
    typeof parameters !== "object" ||
    Array.isArray(parameters) ||
    parameters.type !== "object"
  ) {
    throw new Error(
      `registerTool：工具 "${fn.name}" 的 parameters 必须是 JSON Schema 对象（type: "object"）`
    );
  }
  return fn.name;
}

/**
 * 一次运行可用的工具集合。
 * 内置工具从默认表复制进来，MCP 工具在连接成功后追加；
 * 两者共享同一套 schema 输出、权限判定、preflight 与结果截断。
 */
export class ToolSet {
  private readonly tools = new Map<string, ToolDef>();

  constructor(
    private readonly permissionManager: PermissionManager = globalPermission,
    private readonly actor?: AgentActor,
  ) {}

  get permission(): PermissionManager {
    return this.permissionManager;
  }

  register(def: ToolDef): ToolDef {
    const name = validateTool(def);
    if (this.tools.has(name)) {
      throw new Error(`registerTool：工具名重复 "${name}"，请检查是否注册了两遍`);
    }
    this.tools.set(name, def);
    return def;
  }

  define(def: ToolDef): ToolDef {
    return this.register(def);
  }

  /** 给模型看的工具说明书列表 */
  getSchemas(): OpenAI.ChatCompletionTool[] {
    return [...this.tools.values()].map((tool) => tool.schema);
  }

  listTools(): string[] {
    return [...this.tools.keys()];
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  /** 执行该工具后是否要结束本轮（如提交计划、请求重规划）。 */
  endsRun(name: string): boolean {
    return this.tools.get(name)?.endsRun === true;
  }

  /** 移除工具；Plan Mode 用它把写工具从工具集中物理剔除。 */
  remove(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }

  /**
   * 该工具这次调用是否代表工作区状态已变化。
   * 传入 args 才能支持按参数判断的工具（如 run_shell 里的写文件命令）。
   */
  isProgressTool(name: string, args: ToolArgs = {}): boolean {
    const check = this.tools.get(name)?.progress;
    if (check === undefined) return false;
    if (typeof check === "boolean") return check;
    try {
      return check(args) === true;
    } catch {
      // 判定函数写错不应该影响主流程，保守地当作「没有进展」。
      return false;
    }
  }

  describe(name: string): ToolMeta {
    return this.tools.get(name)?.meta ?? { source: "builtin" };
  }

  /**
   * 统一执行入口：永远返回字符串，永远不抛异常。
   * 内置工具、MCP 工具都走这里，权限 / 截断 / 异常兜底不会出现第二套。
   */
  async execute(name: string, args?: unknown): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      return `未知工具：${name}（可用工具：${this.listTools().join(", ") || "无"}）`;
    }

    if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
      return `参数错误：${name} 的 arguments 必须是一个 JSON 对象`;
    }

    // 廉价的前置检查：不通过就直接返回纠正提示，不进入权限确认，也不执行
    let preflight: string | null | undefined;
    try {
      preflight = tool.preflight?.((args ?? {}) as ToolArgs);
    } catch (error: unknown) {
      return `工具执行出错：${error instanceof Error ? error.message : String(error)}`;
    }
    if (preflight) return preflight;

    // 权限判定统一在这里：硬规则 → 风险分级 → 人工确认
    const meta: ToolMeta = {
      ...(tool.meta ?? { source: "builtin" as const }),
      ...(this.actor ? { agent: this.actor } : {}),
    };
    const decision = await this.permissionManager.check(
      name,
      (args ?? {}) as ToolArgs,
      tool.risk ?? "confirm",
      meta,
    );
    if (!decision.allowed) return decision.reason ?? "操作被拒绝";

    try {
      const result = await tool.run((args ?? {}) as ToolArgs);
      return truncateText(typeof result === "string" ? result : String(result));
    } catch (error: unknown) {
      return `工具执行出错：${error instanceof Error ? error.message : String(error)}`;
    }
  }
}

/** 进程级默认工具集：内置工具在 import 时注册到这里，脚本 / 检查直接用它。 */
export const defaultToolSet = new ToolSet(globalPermission);

/**
 * 复制默认工具集，得到一次运行的可变工具集（之后可追加 MCP 工具）。
 * permission 必须按运行传入，避免并行运行/子智能体互相覆盖确认函数。
 */
export function createToolSet(
  source: ToolSet = defaultToolSet,
  permissionManager: PermissionManager = source.permission,
  actor?: AgentActor,
): ToolSet {
  const set = new ToolSet(permissionManager, actor);
  for (const name of source.listTools()) {
    const tool = source.get(name);
    if (tool) set.register(tool);
  }
  return set;
}

/**
 * 注册一个工具。name 来自 schema.function.name，重复注册会直接抛错，
 * 这样工具名写错/撞名会在启动时就暴露，而不是等模型调用时才发现。
 */
export function registerTool(def: ToolDef): ToolDef {
  return defaultToolSet.register(def);
}

/** 静态工具的写法：registerTool 的别名，语义更清楚 */
export function defineTool(def: ToolDef): ToolDef {
  return registerTool(def);
}

/** 给模型看的工具说明书列表 */
export function getSchemas(): OpenAI.ChatCompletionTool[] {
  return defaultToolSet.getSchemas();
}

export function listTools(): string[] {
  return defaultToolSet.listTools();
}

export function hasTool(name: string): boolean {
  return defaultToolSet.hasTool(name);
}

/** 统一执行入口（默认工具集）。 */
export async function execute(name: string, args?: unknown): Promise<string> {
  return defaultToolSet.execute(name, args);
}
