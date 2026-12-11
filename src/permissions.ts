import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import * as readline from "node:readline/promises";
import { stdin, stdout } from "node:process";

/**
 * 权限与安全边界（唯一判定入口）
 * - 硬规则：工作区路径校验、灾难性命令黑名单 —— 任何开关都无法放行
 * - 风险分级：safe 直接放行 / confirm 人工确认 / deny 永久禁用
 * - 人工确认：可注入 ask（测试、后续聊天确认），非交互终端默认拒绝
 */

export type Risk = "safe" | "confirm" | "deny";
export type AskResult = "y" | "n" | "a";

/** 一次工具调用属于谁：主 Agent 还是某个子智能体。 */
export interface AgentActor {
  id: string;
  role: "main" | "explore" | "worker";
  /** 子智能体的任务目标，用于确认弹窗展示 */
  goal?: string;
}

/** 工具来源：内置工具 / MCP Server。确认弹窗和轨迹展示都靠它区分。 */
export interface ToolMeta {
  source: "builtin" | "mcp";
  /** MCP Server 名 */
  server?: string;
  /** MCP Server 内的原始工具名 */
  tool?: string;
  /** 调用者；子智能体的确认弹窗会显示角色与任务 */
  agent?: AgentActor;
}

export interface AskOutcome {
  answer: AskResult;
  note?: string;
}

export type Ask = (
  name: string,
  args: Record<string, unknown>,
  meta?: ToolMeta,
) => Promise<AskOutcome>;

export interface Decision {
  allowed: boolean;
  reason?: string;
}

/** Agent 只允许操作这个目录：默认启动时的当前目录，可用 NAMI_WORKSPACE 覆盖 */
export const WORKSPACE = (() => {
  const raw = path.resolve(process.env.NAMI_WORKSPACE ?? process.cwd());
  try {
    return realpathSync.native(raw);
  } catch {
    return raw;
  }
})();

/** 只读类工具：命中工作区外路径直接拒绝 */
const PATH_TOOLS = new Set(["read_file", "write_file", "list_dir"]);

/**
 * 明显的灾难性命令。注意：这是安全带，不是边界——
 * 真正的边界是「默认确认 + 非交互拒绝 + shell 不可记忆」。
 */
const DENY_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\*)/,
  /\bsudo\b/,
  /\bmkfs\b/,
  /\bdd\s+if=/,
  /:\(\)\s*\{/,
  /(curl|wget)\b.*\|\s*(sh|bash)\b/,
  />\s*\/dev\/sd/,
];

/** 允许「本次会话一直允许」的工具；run_shell 不在里面，每条命令都要过目 */
export const REMEMBERABLE = new Set(["write_file"]);

/** 这些目录只能由程序自身维护：技能定义、会话日志，禁止 Agent 用 write_file 改写 */
const PROTECTED_WRITE_DIRS = new Set(["skills", ".agent"]);

/** 路径是否在某个根目录内（Windows 不区分大小写）。 */
export function isPathInside(root: string, target: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normalizedTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** 把路径解析成绝对路径；不在指定根目录内（含符号链接/目录联接逃逸）返回 null */
export function resolveInWorkspace(input: string, root = WORKSPACE): string | null {
  const abs = path.resolve(root, input);

  // 目标可能尚不存在（write_file 会新建文件），从最深的存在祖先开始 realpath
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  let real: string;
  try {
    real = realpathSync.native(probe) + abs.slice(probe.length);
  } catch {
    return null; // 解析失败一律拒绝，fail-closed
  }

  return isPathInside(root, real) ? abs : null;
}

// ---------- 终端确认 ----------

let rl: readline.Interface | null = null;

function getReadline(): readline.Interface {
  if (!rl) {
    rl = readline.createInterface({ input: stdin, output: stdout });
    rl.on("SIGINT", () => {
      console.log("\n已取消");
      process.exit(130);
    });
  }
  return rl;
}

/** 任务结束后关掉确认输入，避免进程一直挂着不退出 */
export function closePrompt(): void {
  if (rl) {
    rl.close();
    rl = null;
  }
}

/** 确认界面：展示将要执行的真实内容，而不是模型的自述 */
function renderCall(name: string, args: Record<string, unknown>): string {
  if (name === "run_shell") {
    return `  $ ${String(args.command ?? "")}`;
  }
  if (name === "write_file") {
    const content = typeof args.content === "string" ? args.content : "";
    const max = 400;
    const preview =
      content.length > max
        ? `${content.slice(0, max)}\n...（已截断，共 ${content.length} 字符）`
        : content;
    return `  路径：${String(args.path ?? "")}\n` + preview.split("\n").map((l) => `    ${l}`).join("\n");
  }
  return `  ${JSON.stringify(args)}`;
}

async function terminalAsk(name: string, args: Record<string, unknown>): Promise<AskOutcome> {
  if (!stdin.isTTY) {
    return { answer: "n", note: "当前不是交互式终端，无法确认" };
  }

  console.log(`\n⚠️  Agent 想执行：${name}`);
  console.log(renderCall(name, args));

  const options = "[y]允许 / [n]拒绝" + (REMEMBERABLE.has(name) ? " / [a]本会话一直允许" : "");
  let answer: AskResult = "n";
  for (;;) {
    const input = (await getReadline().question(`${options} > `)).trim().toLowerCase();
    if (input === "y" || input === "n" || (input === "a" && REMEMBERABLE.has(name))) {
      answer = input as AskResult;
      break;
    }
    if (input === "yes") {
      answer = "y";
      break;
    }
  }

  const note =
    answer === "n" ? (await getReadline().question("拒绝原因（可选，回车跳过）> ")).trim() : "";
  return { answer, note: note || undefined };
}

// ---------- 权限管理器 ----------

export class PermissionManager {
  private ask: Ask;
  private autoApprove: boolean;
  private alwaysAllowed = new Set<string>();
  private readonly workspace: string;
  private readonly allowedRoots?: string[];
  private readonly deniedPaths: string[];

  constructor(
    opts: {
      ask?: Ask;
      autoApprove?: boolean;
      /** 子智能体可以用更窄的工作区；默认继承全局 WORKSPACE。 */
      workspace?: string;
      /** 只允许访问这些根目录（绝对路径），用于 worker 的 scope 限制。 */
      allowedRoots?: string[];
      /** 永远禁止访问的目录（如 .agent）。 */
      deniedPaths?: string[];
    } = {},
  ) {
    this.ask = opts.ask ?? terminalAsk;
    this.autoApprove = opts.autoApprove ?? process.env.AGENT_AUTO_APPROVE === "1";
    this.workspace = opts.workspace ?? WORKSPACE;
    this.allowedRoots = opts.allowedRoots?.map((root) => path.resolve(this.workspace, root));
    this.deniedPaths = (opts.deniedPaths ?? []).map((root) => path.resolve(this.workspace, root));
  }

  /**
   * 派生子智能体用的权限管理器：
   * - 继承 ask / autoApprove，但不继承“本会话一直允许”（避免子调用扩大父授权）；
   * - 只能收窄工作区与可访问范围，不能比父更宽。
   */
  child(
    opts: {
      allowedRoots?: string[];
      deniedPaths?: string[];
    } = {},
  ): PermissionManager {
    return new PermissionManager({
      ask: this.ask,
      autoApprove: this.autoApprove,
      workspace: this.workspace,
      ...(opts.allowedRoots ? { allowedRoots: opts.allowedRoots } : {}),
      deniedPaths: [...this.deniedPaths, ...(opts.deniedPaths ?? [])],
    });
  }

  get workspacePath(): string {
    return this.workspace;
  }

  /** 注入确认函数；传 undefined 恢复终端确认（测试用） */
  setAsk(ask?: Ask): void {
    this.ask = ask ?? terminalAsk;
  }

  /** 无人值守预授权；注意硬规则仍然优先，不会被绕过 */
  setAutoApprove(value: boolean): void {
    this.autoApprove = value;
  }

  reset(): void {
    this.alwaysAllowed.clear();
  }

  async check(
    name: string,
    args: Record<string, unknown>,
    risk: Risk = "confirm",
    meta?: ToolMeta,
  ): Promise<Decision> {
    // 第 1 关：硬规则，人也无法放行
    const hard = this.hardLimit(name, args);
    if (hard) return { allowed: false, reason: hard };

    // 第 2 关：风险分级
    if (risk === "deny") {
      return { allowed: false, reason: `工具 ${name} 被策略禁用。` };
    }
    if (risk === "safe" || this.alwaysAllowed.has(name)) {
      return { allowed: true };
    }

    // 第 3 关：人工确认（或无人值守预授权）
    if (this.autoApprove) return { allowed: true };

    const { answer, note } = await this.ask(name, args, meta);
    if (answer === "a" && REMEMBERABLE.has(name)) {
      this.alwaysAllowed.add(name);
      return { allowed: true };
    }
    if (answer === "y" || answer === "a") return { allowed: true };

    let msg = "用户拒绝了这次操作。";
    if (note) msg += `原因：${note}。`;
    msg += "不要重试同一操作；请换一种方式，或向用户说明你想做什么、为什么。";
    return { allowed: false, reason: msg };
  }

  /** 硬规则：工作区范围 + 灾难性命令，永远先于确认执行 */
  private hardLimit(name: string, args: Record<string, unknown>): string | undefined {
    if (PATH_TOOLS.has(name)) {
      // list_dir 的 path 是可选的；缺省等价于 "."，不能跳过 scope 校验。
      const p = typeof args.path === "string" ? args.path : name === "list_dir" ? "." : undefined;
      if (typeof p === "string") {
        const abs = resolveInWorkspace(p, this.workspace);
        if (abs === null) {
          return `路径 ${JSON.stringify(p)} 在工作区 ${this.workspace} 之外，禁止访问。`;
        }
        if (this.deniedPaths.some((root) => isPathInside(root, abs))) {
          return `路径 ${JSON.stringify(p)} 位于受保护目录，禁止访问。`;
        }
        if (this.allowedRoots && !this.allowedRoots.some((root) => isPathInside(root, abs))) {
          return `路径 ${JSON.stringify(p)} 不在本次子任务允许的范围内。`;
        }
        if (name === "write_file") {
          const rel = path.relative(this.workspace, abs);
          const first = rel.split(path.sep)[0]?.toLowerCase() ?? "";
          if (PROTECTED_WRITE_DIRS.has(first)) {
            return `受保护目录：${path.join(this.workspace, first)} 只能由程序维护，禁止用 write_file 修改。`;
          }
        }
      }
    }
    if (name === "run_shell") {
      const cmd = args.command;
      if (typeof cmd === "string") {
        for (const pat of DENY_PATTERNS) {
          if (pat.test(cmd)) {
            return `命令命中危险模式，已被策略拦截：${JSON.stringify(cmd)}`;
          }
        }
      }
    }
    return undefined;
  }
}

/** 全局默认权限管理器：registry.execute 统一调用 */
export const permission = new PermissionManager();
