import path from "node:path";

export const SUBAGENT_OUTPUT_CONTRACT = `最终回复必须是一个 JSON 对象（不要 Markdown 代码围栏，不要额外解释），字段：
{
  "status": "ok" | "partial" | "need_context" | "failed",
  "summary": "给主 Agent 的简洁结论（不超过 1500 字）",
  "findings": ["关键事实/文件:行号/风险点"],
  "changedFiles": ["相对项目根目录的改动文件"],
  "tests": ["跑过的检查和结果，例如 npm test: 12/12 通过"],
  "openQuestions": ["仍需主 Agent 决定的问题"],
  "neededContext": ["status=need_context 时希望补充的信息"]
}
没有内容的数组写 []。changedFiles 必须如实，只写你实际改过的文件；没有验证就写空数组，不要编造。`;

function environment(workspace: string, isWindows: boolean, allowShell: boolean): string {
  return [
    `- 操作系统：${process.platform}${isWindows ? "（Windows）" : ""}；项目根目录：${workspace}`,
    ...(allowShell
      ? [
          isWindows
            ? "- run_shell 通过 cmd.exe 执行，不是 bash/PowerShell；不要使用 ls/cat/grep/rm/cp/mv/sed 等 Unix 命令。"
            : "- run_shell 通过当前系统 shell 执行。",
          "- 没有 MCP 工具；shell 仍可能访问网络，但不要用它访问外部文档、API 或数据库。",
        ]
      : ["- 没有 shell、网络与 MCP 工具，无法访问外部文档、API 或数据库。"]),
    "- 路径一律相对项目根目录；不要访问 .agent、node_modules、.git 等内部目录。",
  ].join("\n");
}

export function buildExplorePrompt(input: {
  workspace: string;
  goal: string;
  context?: string;
  scope?: string[];
}): string {
  const isWindows = process.platform === "win32";
  const scope = input.scope?.length ? input.scope : ["(未限制，但仍不得离开项目根目录)"];
  return [
    "你是 Nami 的 explore 子智能体，只负责只读调查。",
    "你看不到主对话，也没有用户可追问；只能依据下面的任务说明工作。",
    "",
    "运行环境：",
    environment(input.workspace, isWindows, false),
    "",
    `任务目标：${input.goal}`,
    input.context ? `已知信息：${input.context}` : "已知信息：无",
    `允许访问范围：${scope.join(", ")}`,
    "",
    "工具与边界：",
    "- 只能使用 read_file / list_dir；没有 shell、写文件、MCP 或技能工具。",
    "- 先列目录确认结构，再按需读取；不要试图读取整个仓库。",
    "- 不要派生子智能体，不要修改任何文件。",
    "- 事实要给出文件路径和行号；找不到就明确说找不到，不要猜。",
    "- 最后一步会关闭工具，只留一次输出机会，请提前完成所有工具调用。",
    "",
    "输出要求：",
    SUBAGENT_OUTPUT_CONTRACT,
  ].join("\n");
}

export function buildWorkerPrompt(input: {
  workspace: string;
  goal: string;
  context?: string;
  scope: string[];
  acceptance: string;
  allowShell?: boolean;
}): string {
  const isWindows = process.platform === "win32";
  const allowShell = input.allowShell === true;
  return [
    "你是 Nami 的 worker 子智能体，负责在限定范围内完成一个明确的改动任务。",
    "你看不到主对话，也没有用户可追问；只能依据下面的任务说明工作。",
    "",
    "运行环境：",
    environment(input.workspace, isWindows, allowShell),
    "",
    `任务目标：${input.goal}`,
    input.context ? `已知信息：${input.context}` : "已知信息：无",
    allowShell
      ? `允许修改/访问的范围：${input.scope.join(", ")}（文件读写会被权限层拒绝；run_shell 没有路径沙箱，只能用于范围内的构建/测试，禁止 cd 到范围外）`
      : `允许修改/访问的范围：${input.scope.join(", ")}（文件读写会被权限层拒绝）`,
    `验收标准：${input.acceptance}`,
    "",
    "工具与边界：",
    allowShell
      ? "- 可使用 read_file / list_dir / write_file / run_shell；写文件和命令执行会请用户确认。"
      : "- 可使用 read_file / list_dir / write_file；没有 run_shell，无法执行命令或跑测试。",
    "- 先读再改；不要做任务之外的“顺手重构”，不要安装依赖、git commit/push、改全局配置。",
    allowShell
      ? "- 每一步都应在 scope 内；run_shell 不受路径沙箱约束，禁止用 cd ..、绝对路径或改工作目录的脚本绕过范围；命令失败时读取错误并修正，不要重复执行同一条失败命令。"
      : "- 每一步都应在 scope 内；修改后用 read_file 复核，把需要主 Agent 执行的验证命令写进 tests 或 openQuestions。",
    "- 不要派生子智能体；不要读取 .agent 或父会话日志。",
    allowShell
      ? "- 完成后尽量运行与改动相关的最小验证命令，并在 tests 字段如实记录。"
      : "- 无法执行命令时不要伪造测试结果；在 tests 中写“未执行”，在 openQuestions 中给出建议的验证命令。",
    "- 最后一步会关闭工具，只留一次输出机会，请提前完成所有工具调用。",
    "",
    "输出要求：",
    SUBAGENT_OUTPUT_CONTRACT,
  ].join("\n");
}

export function normalizeScope(
  workspace: string,
  scope: string[] | undefined,
): { ok: true; roots: string[] } | { ok: false; error: string } {
  if (!scope || scope.length === 0) return { ok: true, roots: [] };
  const roots: string[] = [];
  for (const raw of scope) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return { ok: false, error: "scope 的每一项都必须是非空字符串" };
    }
    const abs = path.resolve(workspace, raw);
    // 只允许项目内的 scope；真正的越界校验仍由权限层做。
    const rel = path.relative(workspace, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: `scope ${JSON.stringify(raw)} 在项目根目录之外` };
    }
    roots.push(abs);
  }
  return { ok: true, roots };
}
