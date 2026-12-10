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

/**
 * 会改变工作区的命令头。
 * 只在“命令头”位置匹配，避免把参数或文件名里的 md/copy 当成写操作。
 */
const WRITE_HEADS = new Set([
  // Windows cmd
  "copy",
  "xcopy",
  "robocopy",
  "move",
  "ren",
  "rename",
  "del",
  "erase",
  "rmdir",
  "rd",
  "mkdir",
  "md",
  "mklink",
  "touch",
  "attrib",
  // Unix / Git Bash
  "rm",
  "cp",
  "mv",
  "ln",
  "install",
  "truncate",
  "tee",
  "dd",
  "patch",
  "chmod",
  "chown",
  "chgrp",
  "rsync",
]);

const GIT_WRITE_SUBCOMMANDS = new Set([
  "add",
  "commit",
  "restore",
  "checkout",
  "switch",
  "reset",
  "clean",
  "stash",
  "merge",
  "rebase",
  "pull",
  "cherry-pick",
  "revert",
  "apply",
  "am",
  "mv",
  "rm",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_WRITE_SUBCOMMANDS = new Set([
  "i",
  "install",
  "add",
  "remove",
  "uninstall",
  "un",
  "update",
  "upgrade",
  "ci",
  "dedupe",
  "prune",
  "rebuild",
  "init",
  "version",
  "pack",
]);
const BUILD_SCRIPTS = new Set(["build", "web:build", "web:install", "prepare", "postinstall"]);
const FORMATTERS = new Set(["prettier", "eslint", "tsc", "vitest"]);

/**
 * 把引号内的内容替换成空格，避免把字符串里的 `>`、`copy` 当成命令。
 * 只处理单引号和双引号；命令本身不会因为丢失引号内容而改变命令头。
 */
function maskQuotedText(text: string): string {
  let masked = "";
  let quote: "'" | '"' | null = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      masked += " ";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      masked += " ";
      continue;
    }
    masked += char;
  }
  return masked;
}

/** 按 &&、||、;、| 拆分命令，逐个检查子命令。 */
function splitSegments(text: string): string[] {
  return maskQuotedText(text)
    .split(/&&|\|\||[;|]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/** 取子命令的 token；去掉 if (...) { ... } 这类包裹的前导括号。 */
function segmentTokens(segment: string): string[] {
  return segment
    .replace(/^[([{]+/, "")
    .replace(/[)\]}]+$/, "")
    .split(/\s+/)
    .filter(Boolean);
}

const NULL_REDIRECT_RE =
  /(?:^|\s)(?:[0-9]?|&)>{1,2}\s*(?:\/dev\/null|nul|\$null)(?=$|\s|[|&;])/gi;

/** 引号外出现 >、>>、2>、&> 才算是写文件；2>&1、>=、>nul 不算。 */
function hasWriteRedirection(segment: string): boolean {
  const withoutNull = segment.replace(NULL_REDIRECT_RE, " ");
  return /(?:^|[^>])>{1,2}(?!&|=)/.test(withoutNull);
}

/** 取 git 子命令，跳过 -C/-c/--git-dir 等全局选项及其参数。 */
function gitSubcommand(tokens: string[]): string | undefined {
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    return token.toLowerCase();
  }
  return undefined;
}

/** 格式化/编译工具是否带写回参数。 */
function hasFormatterWrite(tokens: string[]): boolean {
  const index = tokens.findIndex((token) => FORMATTERS.has(token.toLowerCase()));
  if (index === -1) return false;
  const tool = tokens[index]!.toLowerCase();
  const args = tokens.slice(index + 1).map((arg) => arg.toLowerCase());
  if (tool === "prettier") return args.includes("--write");
  if (tool === "eslint") return args.includes("--fix");
  if (tool === "vitest") return args.includes("--update") || args.includes("-u");
  // tsc 默认会写文件；仅 --noEmit / --showConfig 是只读。
  return !args.includes("--noemit") && !args.includes("--showconfig");
}

/** 包管理器的安装/构建类子命令。 */
function isPackageWrite(tokens: string[]): boolean {
  const sub = tokens[1]?.toLowerCase();
  if (!sub) return false;
  if (PACKAGE_WRITE_SUBCOMMANDS.has(sub)) return true;
  if (sub === "run") {
    const script = tokens.slice(2).find((token) => !token.startsWith("-"));
    return BUILD_SCRIPTS.has(script?.toLowerCase() ?? "");
  }
  if (sub === "exec" || sub === "dlx") return hasFormatterWrite(tokens.slice(2));
  return false;
}

/** sed -i / perl -pi 原地修改。 */
function isInPlaceEdit(tokens: string[]): boolean {
  const head = tokens[0]?.toLowerCase();
  if (head === "sed") {
    return tokens.some(
      (token) => token.startsWith("--in-place") || /^-[A-Za-z]*i/.test(token),
    );
  }
  if (head === "perl") {
    return tokens.some((token) => /^-[A-Za-z]*i/.test(token));
  }
  return false;
}

/**
 * 这条命令是否改动了工作区。
 * 只用于「有进展」判定，不影响权限确认——写操作本身仍要人工确认。
 * 注意：node/python 等脚本内部的写操作无法从命令行静态识别，属于已知缺口。
 */
export function mutatesWorkspace(command: string): boolean {
  const text = command.trim();
  if (!text) return false;

  for (const segment of splitSegments(text)) {
    if (hasWriteRedirection(segment)) return true;

    const tokens = segmentTokens(segment);
    const head = tokens[0]?.toLowerCase();
    if (!head) continue;

    if (WRITE_HEADS.has(head)) return true;
    if (head === "git" && GIT_WRITE_SUBCOMMANDS.has(gitSubcommand(tokens) ?? "")) return true;
    if (PACKAGE_MANAGERS.has(head) && isPackageWrite(tokens)) return true;
    if ((head === "npx" || head === "bunx") && hasFormatterWrite(tokens.slice(1))) return true;
    if (FORMATTERS.has(head) && hasFormatterWrite(tokens)) return true;
    if (isInPlaceEdit(tokens)) return true;
    if (head === "find" && tokens.some((token) => token.toLowerCase() === "-delete")) return true;
  }

  return false;
}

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

  // 命令里带写操作（重定向、git commit、npm install 等）才算有进展，
  // 否则「改完再用 run_shell 验证」会被重复检测误拦。
  progress(args) {
    return typeof args.command === "string" && mutatesWorkspace(args.command);
  },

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
