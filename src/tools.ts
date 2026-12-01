import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const execAsync = promisify(exec);

export async function readFile(path: string): Promise<string> {
  return fsReadFile(path, "utf-8");
}

export async function writeFile(path: string, content: string): Promise<string> {
  try {
    await fsWriteFile(path, content, "utf-8");
    return `已写入 ${path}（${content.length} 字符）`;
  } catch (e:unknown) {
    // 返回字符串给LLM看到
    return `写入失败：${e instanceof Error ? e.message : String(e)}。请检查路径是否正确？`;
  }
}


export async function runShell(command: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  let answer: string;
  try {
    answer = await rl.question(`\n[需要确认] 执行命令：${command}\n允许？(y/n) `);
  } finally {
    rl.close();
  }

  if (answer.trim().toLowerCase() !== "y") {
    return "用户拒绝执行该命令";
  }

  try {
    const { stdout, stderr } = await execAsync(command, { timeout: 60_000 });
    const combined = stdout + stderr;
    return combined.slice(-4000) || "(无输出)";
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("timed out")) {
      return "命令超时（60 秒）";
    }
    return `命令执行出错：${error instanceof Error ? error.message : String(error)}`;
  }
}

export const TOOL_FUNCS: Record<
  string,
  (...args: any[]) => Promise<string>
> = {
  read_file: readFile,
  write_file: writeFile,
  run_shell: runShell,
};