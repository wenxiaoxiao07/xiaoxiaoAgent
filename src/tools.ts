import { readFile as fsReadFile, writeFile as fsWriteFile, mkdir, stat } from "node:fs/promises";
import { exec } from "node:child_process";
import path from "node:path";
import * as readline from "node:readline/promises";
import { stdin, stdout } from "node:process";

/** 工具只允许在当前项目目录内操作 */
const ROOT = process.cwd();
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_READ_CHARS = 30_000;
const MAX_OUTPUT_CHARS = 4_000;
const SHELL_TIMEOUT_MS = 60_000;

type Args = Record<string, unknown>;

/** 把 Buffer 转成文本：优先 UTF-8，失败则按 GBK（Windows 中文控制台）解码 */
function decode(buf: Buffer): string {
  if (!buf || buf.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return buf.toString("utf-8");
    }
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 校验并解析路径，拒绝跳出项目目录的访问 */
function resolveInProject(p: unknown): { ok: true; abs: string } | { ok: false; error: string } {
  if (typeof p !== "string" || p.trim() === "") {
    return { ok: false, error: "参数错误：path 必须是非空字符串" };
  }
  const abs = path.resolve(ROOT, p);
  const rel = path.relative(ROOT, abs);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return { ok: false, error: `拒绝访问：${abs} 不在项目目录 ${ROOT} 内` };
  }
  return { ok: true, abs };
}

function truncate(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return (
    `${text.slice(0, half)}\n\n[...中间省略 ${text.length - limit} 字符...]\n\n` +
    text.slice(text.length - half)
  );
}

export async function readFile({ path: p }: Args): Promise<string> {
  const r = resolveInProject(p);
  if (!r.ok) return r.error;

  try {
    const info = await stat(r.abs);
    if (!info.isFile()) return `读取失败：${p} 不是文件`;
    if (info.size > MAX_READ_BYTES) {
      return `读取失败：文件过大（${(info.size / 1024 / 1024).toFixed(1)} MB）`;
    }
    const buf = await fsReadFile(r.abs);
    const text = decode(buf);
    if (text.length > MAX_READ_CHARS) {
      return (
        text.slice(0, MAX_READ_CHARS) +
        `\n\n[...内容过长已截断，文件共 ${text.length} 字符，可分段读取...]`
      );
    }
    return text.length === 0 ? "(空文件)" : text;
  } catch (e) {
    return `读取失败：${errText(e)}`;
  }
}

export async function writeFile({ path: p, content }: Args): Promise<string> {
  const r = resolveInProject(p);
  if (!r.ok) return r.error;

  if (typeof content !== "string") {
    return "写入失败：参数 content 必须是字符串";
  }

  try {
    await mkdir(path.dirname(r.abs), { recursive: true });
    await fsWriteFile(r.abs, content, "utf-8");
    return `已写入 ${path.relative(ROOT, r.abs) || "."}（${content.length} 字符）`;
  } catch (e) {
    return `写入失败：${errText(e)}`;
  }
}

// ---- 命令行确认：在同一个会话里只创建一次 readline，避免把 stdin 关掉 ----
let rl: readline.Interface | null = null;
let alwaysAllowShell = false;
const AUTO_APPROVE = process.env.AGENT_AUTO_APPROVE === "1";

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

/** 询问用户是否允许执行命令；返回拒绝原因时不会执行 */
async function confirmCommand(command: string): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  if (alwaysAllowShell || AUTO_APPROVE) return { allowed: true };

  if (!stdin.isTTY) {
    return {
      allowed: false,
      reason:
        "未执行：当前不是交互式终端，无法确认命令。请在终端里运行，或设置环境变量 AGENT_AUTO_APPROVE=1 允许自动执行。",
    };
  }

  const answer = (
    await getReadline().question(
      `\n[需要确认] 执行命令：${command}\n  y = 允许本次   a = 本会话全部允许   n = 拒绝\n请选择 (y/a/n)：`
    )
  )
    .trim()
    .toLowerCase();

  if (answer === "a" || answer === "all" || answer === "always") {
    alwaysAllowShell = true;
    return { allowed: true };
  }
  if (answer === "y" || answer === "yes") return { allowed: true };
  return { allowed: false, reason: "用户拒绝执行该命令" };
}

interface ExecResult {
  stdout: Buffer;
  stderr: Buffer;
  code: number | string | null;
  killed: boolean;
  spawnError?: string;
}

function execBuffer(command: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    try {
      exec(
        command,
        {
          cwd: ROOT,
          timeout: SHELL_TIMEOUT_MS,
          maxBuffer: 10 * 1024 * 1024,
          encoding: "buffer",
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const e = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
          resolve({
            stdout: (stdout as Buffer) ?? Buffer.alloc(0),
            stderr: (stderr as Buffer) ?? Buffer.alloc(0),
            code: e ? (e.code ?? 1) : 0,
            killed: Boolean(e?.killed),
          });
        }
      );
    } catch (e) {
      // 某些环境（安全软件/沙箱）会直接拒绝创建子进程
      resolve({
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        code: 1,
        killed: false,
        spawnError: errText(e),
      });
    }
  });
}

export async function runShell({ command }: Args): Promise<string> {
  if (typeof command !== "string" || command.trim() === "") {
    return "命令执行出错：参数 command 必须是非空字符串";
  }

  const decision = await confirmCommand(command);
  if (!decision.allowed) return decision.reason;

  const result = await execBuffer(command);
  if (result.spawnError) return `命令执行出错（无法启动子进程）：${result.spawnError}`;
  if (result.killed) return "命令超时（60 秒），已终止";

  const combined = [decode(result.stdout), decode(result.stderr)]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");

  if (result.code !== 0) {
    return `命令执行出错（退出码 ${result.code}）：\n${truncate(combined) || "(无输出)"}`;
  }
  return truncate(combined) || "(无输出)";
}

export const TOOL_FUNCS: Record<string, (args: Args) => Promise<string>> = {
  read_file: readFile,
  write_file: writeFile,
  run_shell: runShell,
};
