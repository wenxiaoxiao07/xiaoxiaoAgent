import { exec } from "node:child_process";
import { defineTool, truncateText } from "../registry.js";
import { decode, errText, ROOT } from "./shared.js";

const SHELL_TIMEOUT_MS = 60_000;
const SHELL_OUTPUT_CHARS = 4_000;
const IS_WINDOWS = process.platform === "win32";

/** 明显属于 Unix 的写法；只在 Windows 下用于提前纠正模型，避免执行后报一堆费解错误 */
const UNIX_TOKEN = "ls|cat|grep|sed|awk|rm|cp|mv|head|tail|touch|chmod|ln|pwd|which";
const UNIX_COMMAND_RE = new RegExp(
  `^(?:${UNIX_TOKEN})\\b|(?:&&|\\|\\||;|\\|)\\s*(?:${UNIX_TOKEN})\\b|2>\\s*/dev/null|\\bfind\\s+[.-]`,
  "i"
);

export function detectUnixCommand(command: string): boolean {
  return UNIX_COMMAND_RE.test(command.trim());
}

export function unixMismatchHint(command: string): string | null {
  if (!IS_WINDOWS || !detectUnixCommand(command)) return null;
  return (
    "未执行：当前是 Windows cmd.exe，不是 bash/PowerShell。列目录用 dir，读文件优先用 read_file，" +
    "查找文件用 dir /s /b，搜索文本用 findstr；不要使用 ls、cat、find、grep 或 2>/dev/null 等 Unix 命令和语法。"
  );
}

const SHELL_DESCRIPTION = IS_WINDOWS
  ? "在项目根目录通过 Windows cmd.exe 执行命令（不是 bash/PowerShell）。列目录用 dir，查找文件用 dir /s /b，搜索文本用 findstr；不支持 ls/cat/find/grep 等 Unix 命令。执行前需用户确认。"
  : "在项目根目录执行一条 shell 命令，返回退出码和输出（执行前需用户确认）。";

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
        (error, out, err) => {
          const e = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
          resolve({
            stdout: (out as Buffer) ?? Buffer.alloc(0),
            stderr: (err as Buffer) ?? Buffer.alloc(0),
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

export const runShellTool = defineTool({
  schema: {
    type: "function",
    function: {
      name: "run_shell",
      description: SHELL_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "要执行的命令" },
        },
        required: ["command"],
      },
    },
  },

  risk: "confirm",

  preflight(args) {
    return typeof args.command === "string" ? unixMismatchHint(args.command) : null;
  },

  async run({ command }) {
    if (typeof command !== "string" || command.trim() === "") {
      return "命令执行出错：参数 command 必须是非空字符串";
    }

    const result = await execBuffer(command);
    if (result.spawnError) return `命令执行出错（无法启动子进程）：${result.spawnError}`;
    if (result.killed) return "命令超时（60 秒），已终止";

    const combined = [decode(result.stdout), decode(result.stderr)]
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n");

    if (result.code !== 0) {
      return `命令执行出错（退出码 ${result.code}）：\n${truncateText(combined, SHELL_OUTPUT_CHARS) || "(无输出)"}`;
    }
    return truncateText(combined, SHELL_OUTPUT_CHARS) || "(无输出)";
  },
});
