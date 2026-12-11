import OpenAI from "openai";
import type { ContextConfig } from "../context/types.js";
import { buildSkillIndex, getSkillWarnings } from "../skills/index.js";
import { DEFAULT_REPEAT_MAX_TIMES, DEFAULT_REPEAT_WINDOW_STEPS } from "./repeat.js";

/** 解析非负整数环境变量；非法或小于下限时回退默认值。 */
function toInt(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) return fallback;
  return value;
}

export const MODEL = process.env.MODEL ?? "deepseek-chat";
export const MAX_STEPS = Number(process.env.MAX_STEPS ?? 50) || 50;

/** 重复调用检测：窗口步数 + 连续相同结果的次数阈值。 */
export const REPEAT_WINDOW_STEPS = toInt(
  process.env.NAMI_REPEAT_WINDOW,
  DEFAULT_REPEAT_WINDOW_STEPS,
  0,
);
export const REPEAT_MAX_TIMES = toInt(process.env.NAMI_REPEAT_MAX, DEFAULT_REPEAT_MAX_TIMES, 1);

const IS_WINDOWS = process.platform === "win32";
const SHELL_NAME = IS_WINDOWS ? "cmd.exe" : (process.env.SHELL ?? "/bin/sh");

const SKILL_INDEX = buildSkillIndex();
for (const warning of getSkillWarnings()) console.warn(`[技能] ${warning}`);

/** 系统提示：运行环境 + 工具使用偏好 + 技能索引（启动时构建一次） */
export const SYSTEM_PROMPT = [
  "你是一个能操作本地文件和命令行的编程助手。",
  "但是仅限于当前目录下，不要离开本项目目录进行修改文件；需要时调用工具，完成任务后直接用文字总结，不要再调用工具。",
  "",
  "运行环境（必须遵守）：",
  `- 操作系统：${process.platform}${IS_WINDOWS ? "（Windows）" : ""}；项目根目录：${process.cwd()}`,
  `- run_shell 通过 ${SHELL_NAME} 执行命令${IS_WINDOWS ? "，不是 bash，也不是 PowerShell" : ""}。`,
  IS_WINDOWS
    ? "- Windows 命令写法：列目录 dir；查找文件 dir /s /b 文件名；搜索文本 findstr；不要使用 ls、cat、find、grep、rm、cp、mv、sed、awk、head、tail、2>/dev/null 等 Unix 命令或语法。"
    : "- 命令写法遵循当前系统 shell。",
  "- 读取文件内容优先用 read_file（只读、不需要确认），不要用 cat/type 读文件；写文件用 write_file。",
  "- run_shell 只用于构建、测试、运行程序、git 等必须执行命令的场景。",
  "- 工具失败时不要凭空猜测项目内容：换正确工具或当前平台的写法重试，或说明失败原因。",
  "- 需要并行调查大量文件、或要把一段独立工作隔离出主上下文时，可以用 delegate_task 派子智能体：explore 只读并行，worker 可写文件/跑命令但串行。子智能体看不到当前对话，任务必须自包含；worker 必须给 scope 和 acceptance，每轮最多 4 个；子智能体只有一层。小任务直接自己做，不要为了用而用。",
  ...(SKILL_INDEX ? ["", SKILL_INDEX] : []),
].join("\n");

/** 上下文压缩配置：窗口 - 预留 = 触发线；keepRecent 是压缩后至少保留的 token。 */
export const CONTEXT_CONFIG: ContextConfig = {
  contextWindow: Number(process.env.NAMI_CONTEXT_WINDOW ?? 128000) || 128000,
  reserveTokens: Number(process.env.NAMI_CONTEXT_RESERVE ?? 16384) || 16384,
  keepRecentTokens: Number(process.env.NAMI_CONTEXT_KEEP ?? 20000) || 20000,
};

export const CONTEXT_ENABLED = process.env.NAMI_CONTEXT_DISABLE !== "1";
export const SUMMARY_MAX_TOKENS = Math.min(
  Math.max(1024, Math.floor(CONTEXT_CONFIG.reserveTokens * 0.8)),
  8000,
);

export function createClient(): OpenAI {
  const apiKey = process.env.API_KEY;
  if (!apiKey) throw new Error("缺少 API_KEY：请在 .env 里设置 API_KEY=sk-xxx");
  return new OpenAI({
    apiKey,
    baseURL: process.env.BASE_URL ?? "https://api.deepseek.com",
  });
}
